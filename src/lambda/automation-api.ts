import pg from "pg";
import { FakeEmailSender, type EmailSender } from "@/server/automation/email";
import { SesSettingsError, sesEmailSettings } from "@/server/automation/email-ses";
import {
  createAutomationService,
  type AutomationRequest,
  type AutomationService,
} from "@/server/automation/service";
import { createPgAutomationStore, type AutomationPool } from "@/server/automation/store";
import { safeErrorInfo } from "@/server/integrations/api/errors";
import { resolveEdge } from "@/server/integrations/edge/config";
import type { KmsDecryptor } from "@/server/integrations/kms";
import { createAwsKmsDecryptor, createKmsClient } from "@/server/integrations/kms-aws";
import { FakeKms } from "@/server/integrations/kms-fake";
import { logger } from "@/server/log/logger";
import { AwsConfigError, loadDatabasePassword } from "./aws-runtime";
import { callerOf, type HttpApiEvent, type HttpApiResult } from "./integration-api";

/**
 * The Automation API's Lambda (Stage 15.4) - SOURCE only; deployment needs its own approval.
 * HTTP API event (payload format 2.0) -> automation service. Timeout 30 s (design 6).
 *
 * Settings (names only are ever logged):
 *   DATABASE_URL                  the credentialtrack_automation role, without a password
 *   DB_SECRET_ARN                 its password (Secrets Manager)
 *   AUTOMATION_COGNITO_CLIENT_ID  the one automation client (n8n)
 *   INTEGRATIONS_EDGE_*           rate counters (DynamoDB in AWS)
 *   INTEGRATIONS_AWS_REGION + INTEGRATIONS_KMS_KEY_ARN   opening outgoing webhook secrets
 *                                 (locally: INTEGRATIONS_FAKE_KMS_KEY; neither: claims answer 503)
 *   AUTOMATION_EMAIL_ALLOWED      "true" opens the e-mail gate; refused in production until a real
 *                                 e-mail adapter is approved (fake sender locally)
 *   AUTOMATION_APP_URL            the web app's origin for the link in e-mails (gate open only)
 *   AUTOMATION_EMAIL_PROVIDER     "fake" (default) or "ses"; "ses" is refused everywhere until the
 *                                 SES SDK package and SES production access are approved
 *                                 (it is checked with AUTOMATION_SES_REGION, AUTOMATION_EMAIL_FROM
 *                                 and the optional AUTOMATION_SES_CONFIGURATION_SET first)
 * Anything missing or not valid: 503.
 */
type Env = Record<string, string | undefined>;

const REQUEST_ID = /^[A-Za-z0-9=_-]{1,128}$/;
const CLIENT_ID = /^[A-Za-z0-9_+]{1,128}$/;
const KMS_KEY_ARN = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):[0-9]{12}:key\/[A-Za-z0-9-]{1,128}$/;

export function toAutomationRequest(event: HttpApiEvent): AutomationRequest {
  const headers = new Map(
    Object.entries(event.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const id = event.requestContext?.requestId ?? "";
  return {
    routeKey: event.routeKey ?? "",
    pathParameters: event.pathParameters ?? {},
    headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
    rawBody: Buffer.from(event.body ?? "", event.isBase64Encoded ? "base64" : "utf8"),
    caller: callerOf(event),
    requestId: REQUEST_ID.test(id) ? id : "unknown",
  };
}

export function createAutomationHandler(getService: () => Promise<AutomationService>) {
  return async (event: HttpApiEvent): Promise<HttpApiResult> => {
    const request = toAutomationRequest(event);
    const { requestId } = request;
    let service: AutomationService;
    try {
      service = await getService();
    } catch (error) {
      const reason =
        error instanceof AwsConfigError
          ? { code: error.code }
          : { code: "startup_failed", ...safeErrorInfo(error) };
      logger.error(
        { component: "automation-api", requestId, ...reason },
        "The Automation API cannot start",
      );
      return {
        statusCode: 503,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "retry-after": "30",
          "x-request-id": requestId,
        },
        body: JSON.stringify({ error: { code: "unavailable", requestId } }),
      };
    }
    const response = await service.handle(request);
    return {
      statusCode: response.status,
      headers: response.headers,
      body: JSON.stringify(response.body),
    };
  };
}

/** KMS for outgoing webhook secrets: AWS with a key ARN; the fake only outside production. */
export function automationKms(env: Env): KmsDecryptor | null {
  const production = env.NODE_ENV === "production";
  const keyArn = env.INTEGRATIONS_KMS_KEY_ARN?.trim() ?? "";
  if (keyArn) {
    const region = env.INTEGRATIONS_AWS_REGION?.trim() ?? "";
    if (KMS_KEY_ARN.exec(keyArn)?.[1] !== region) {
      throw new AwsConfigError(
        "INTEGRATIONS_KMS_KEY_ARN",
        "INTEGRATIONS_KMS_KEY_ARN must be a key ARN in INTEGRATIONS_AWS_REGION",
      );
    }
    return createAwsKmsDecryptor(createKmsClient(region), keyArn);
  }
  if (production) {
    throw new AwsConfigError("INTEGRATIONS_KMS_KEY_ARN", "INTEGRATIONS_KMS_KEY_ARN is not set");
  }
  const fakeKey = env.INTEGRATIONS_FAKE_KMS_KEY ?? "";
  return fakeKey.length >= 32 ? new FakeKms(fakeKey) : null;
}

const EMAIL_PROVIDERS = ["fake", "ses"] as const;

/**
 * The e-mail gate (Stage 15.6). Closed unless AUTOMATION_EMAIL_ALLOWED is exactly "true". Open:
 * production is refused (no approved adapter), "ses" is refused everywhere (not enabled), and
 * the fake sender - which never sends anything - is used locally. Every refusal stops the start
 * of the Automation API (503), so a wrong setting can never fall back to something else.
 */
export function automationEmail(env: Env): { sender: EmailSender; appUrl: string } | null {
  if (env.AUTOMATION_EMAIL_ALLOWED?.trim() !== "true") return null;
  const provider = env.AUTOMATION_EMAIL_PROVIDER?.trim() || "fake";
  if (!(EMAIL_PROVIDERS as readonly string[]).includes(provider)) {
    throw new AwsConfigError(
      "AUTOMATION_EMAIL_PROVIDER",
      "AUTOMATION_EMAIL_PROVIDER must be fake or ses",
    );
  }
  if (env.NODE_ENV === "production") {
    throw new AwsConfigError(
      "AUTOMATION_EMAIL_ALLOWED",
      "No production e-mail adapter is approved yet: AUTOMATION_EMAIL_ALLOWED must stay off",
    );
  }
  const raw = env.AUTOMATION_APP_URL?.trim() ?? "";
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    url = null;
  }
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !local) || url.pathname !== "/" || url.search) {
    throw new AwsConfigError("AUTOMATION_APP_URL", "AUTOMATION_APP_URL must be the app's origin");
  }
  if (provider === "ses") {
    try {
      sesEmailSettings(env);
    } catch (error) {
      if (error instanceof SesSettingsError) {
        throw new AwsConfigError(error.setting, `${error.setting} is missing or not valid`);
      }
      throw error;
    }
    throw new AwsConfigError(
      "AUTOMATION_EMAIL_PROVIDER",
      "The SES adapter is not enabled: it needs an approved SDK package and SES production access",
    );
  }
  return { sender: new FakeEmailSender(), appUrl: url.origin };
}

async function startService(env: Env): Promise<AutomationService> {
  if (!env.DATABASE_URL) throw new AwsConfigError("DATABASE_URL", "DATABASE_URL is not set");
  const clientId = env.AUTOMATION_COGNITO_CLIENT_ID?.trim() ?? "";
  if (!CLIENT_ID.test(clientId)) {
    throw new AwsConfigError(
      "AUTOMATION_COGNITO_CLIENT_ID",
      "AUTOMATION_COGNITO_CLIENT_ID is missing or not valid",
    );
  }
  const edge = resolveEdge(env);
  if (edge.status !== "ready") {
    throw new AwsConfigError("INTEGRATIONS_EDGE_DRIVER", "The edge settings are not valid");
  }
  const kms = automationKms(env);
  const email = automationEmail(env);
  await loadDatabasePassword(env);
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-automation-api",
    idle_in_transaction_session_timeout: 15_000,
    // Below the Lambda's 30 s; longer than the 25 s statement limit inside PostgreSQL.
    query_timeout: 27_000,
  });
  pool.on("error", () => {}); // a dropped idle connection must not crash the container
  return createAutomationService({
    store: createPgAutomationStore(pool as unknown as AutomationPool),
    edge: edge.settings.edge,
    automationClientId: clientId,
    kms,
    email,
  });
}

let shared: Promise<AutomationService> | undefined;
/** One service per container. A failed start is tried again on the next request. */
export const handler = createAutomationHandler(
  () =>
    (shared ??= startService(process.env).catch((error: unknown) => {
      shared = undefined;
      throw error;
    })),
);
