import pg from "pg";
import { safeErrorInfo } from "@/server/integrations/api/errors";
import { resolveEdge } from "@/server/integrations/edge/config";
import { createAwsKmsDecryptor, createKmsClient } from "@/server/integrations/kms-aws";
import {
  createIngestService,
  type IngestRequest,
  type IngestResponse,
  type IngestService,
} from "@/server/integrations/webhooks/ingest";
import {
  createPgIngestStore,
  ingestRoleGuard,
  type Queryable,
} from "@/server/integrations/webhooks/store";
import { logger } from "@/server/log/logger";
import { AwsConfigError, loadDatabasePassword } from "./aws-runtime";
import type { HttpApiEvent, HttpApiResult } from "./integration-api";

/**
 * The webhook intake's Lambda (Stage 13.8), behind `POST /v1/webhooks/{integrationId}`. The route
 * has no authorizer: the signature check inside the ingest service is the only authentication.
 *
 * Settings: DATABASE_URL (the ingest role, without a password), DB_SECRET_ARN (its password),
 * INTEGRATIONS_AWS_REGION, INTEGRATIONS_KMS_KEY_ARN, and the edge settings (INTEGRATIONS_EDGE_*,
 * INTEGRATIONS_RATE_LIMIT_WEBHOOK). Anything missing: 503, so the sender tries again.
 */
type Env = Record<string, string | undefined>;

const KMS_KEY_ARN = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):[0-9]{12}:key\/[A-Za-z0-9-]{1,128}$/;

/** The path value is only a name to look up; nothing else in the event says who is calling. */
export function toIngestRequest(event: HttpApiEvent): IngestRequest {
  const headers = new Map(
    Object.entries(event.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  return {
    publicId: event.pathParameters?.integrationId ?? "",
    headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
    // The exact bytes that were signed.
    rawBody: Buffer.from(event.body ?? "", event.isBase64Encoded ? "base64" : "utf8"),
  };
}

const UNAVAILABLE: IngestResponse = {
  status: 503,
  body: { error: { code: "temporarily_unavailable", message: "Please retry later." } },
  retryAfterSeconds: 30,
};

function toResult(response: IngestResponse): HttpApiResult {
  const retry = "retryAfterSeconds" in response ? response.retryAfterSeconds : undefined;
  return {
    statusCode: response.status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(retry ? { "retry-after": String(retry) } : {}),
    },
    body: JSON.stringify(response.body),
  };
}

export function createWebhookHandler(getService: () => Promise<IngestService>) {
  const log = logger.child({ component: "webhook-ingest" });
  return async (event: HttpApiEvent): Promise<HttpApiResult> => {
    let service: IngestService;
    try {
      service = await getService();
    } catch (error) {
      const reason =
        error instanceof AwsConfigError
          ? { code: error.code }
          : { code: "startup_failed", ...safeErrorInfo(error) };
      log.error(reason, "The webhook intake cannot start");
      return toResult(UNAVAILABLE);
    }
    try {
      return toResult(await service.ingest(toIngestRequest(event)));
    } catch (error) {
      // The sender may send the same delivery again: a repeated delivery id has no second effect.
      log.error({ code: "unexpected", ...safeErrorInfo(error) }, "The webhook intake failed");
      return toResult(UNAVAILABLE);
    }
  };
}

/** The key and its region, or a clear error that names the setting and never its value. */
export function kmsSettings(env: Env): { region: string; keyArn: string } {
  const region = env.INTEGRATIONS_AWS_REGION?.trim() ?? "";
  const keyArn = env.INTEGRATIONS_KMS_KEY_ARN?.trim() ?? "";
  const keyRegion = KMS_KEY_ARN.exec(keyArn)?.[1];
  if (!keyRegion || keyRegion !== region) {
    throw new AwsConfigError(
      "INTEGRATIONS_KMS_KEY_ARN",
      "INTEGRATIONS_KMS_KEY_ARN must be a key ARN in INTEGRATIONS_AWS_REGION",
    );
  }
  return { region, keyArn };
}

async function startService(env: Env): Promise<IngestService> {
  if (!env.DATABASE_URL) throw new AwsConfigError("DATABASE_URL", "DATABASE_URL is not set");
  const kms = kmsSettings(env);
  const edge = resolveEdge(env);
  if (edge.status !== "ready") {
    throw new AwsConfigError("INTEGRATIONS_EDGE_DRIVER", "The edge settings are not valid");
  }
  await loadDatabasePassword(env);
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-webhook-ingest",
    statement_timeout: 5_000,
    // Longer than the limit inside PostgreSQL: only for a network that stopped answering.
    query_timeout: 6_000,
  });
  // Only idle connections need this: pool.query() handles a connection that breaks while in use.
  pool.on("error", () => {});
  return createIngestService({
    store: createPgIngestStore(ingestRoleGuard(pool as unknown as Queryable)),
    decryptor: createAwsKmsDecryptor(createKmsClient(kms.region), kms.keyArn),
    edge: edge.settings.edge,
    webhookRateLimit: edge.settings.limits.webhook,
  });
}

let shared: Promise<IngestService> | undefined;
/** One service per container. A failed start is tried again on the next request. */
export const handler = createWebhookHandler(
  () =>
    (shared ??= startService(process.env).catch((error: unknown) => {
      shared = undefined;
      throw error;
    })),
);
