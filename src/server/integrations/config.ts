import "server-only";
import { logger } from "@/server/log/logger";
import type { CognitoClientAdmin } from "./cognito";
import { createAwsCognitoClientAdmin, createCognitoClient, type CognitoSend } from "./cognito-aws";
import { FakeCognito } from "./cognito-fake";
import type { KmsDataKeyGenerator } from "./kms";
import { createAwsKmsDataKeyGenerator, createKmsClient, type KmsSend } from "./kms-aws";
import { FakeKms } from "./kms-fake";

/**
 * Which KMS and Cognito the integrations admin uses (Stage 13.2). Server-only environment
 * variables (never NEXT_PUBLIC_):
 *
 *   INTEGRATIONS_DRIVER                   "off" (or unset) | "fake" | "aws"
 *   INTEGRATIONS_AWS_REGION               aws: e.g. ap-southeast-2
 *   INTEGRATIONS_KMS_KEY_ARN              aws: the integration-secrets key (a key ARN, not an alias)
 *   INTEGRATIONS_COGNITO_USER_POOL_ID     aws: the user pool of the app clients
 *   INTEGRATIONS_COGNITO_RESOURCE_SERVER  resource server identifier (default credentialtrack-api)
 *   INTEGRATIONS_FAKE_KMS_KEY             fake: >= 32 characters, local development only
 *
 * Rules: missing or invalid settings -> the feature is OFF ("misconfigured"); problems name the
 * variables, never their values; the fake driver is refused in production; aws never falls back
 * to the fake. Only the web app's capabilities are built here: KMS GenerateDataKey (no Decrypt)
 * and the Cognito client admin (no client listing, no DescribeUserPoolClient). AWS credentials
 * come from the runtime role, never from configuration.
 */
export interface IntegrationServices {
  driver: "fake" | "aws";
  kms: KmsDataKeyGenerator;
  cognito: CognitoClientAdmin;
  resourceServer: string;
}

export type IntegrationsResolution =
  | { status: "disabled" }
  | { status: "misconfigured"; problems: string[] }
  | { status: "ready"; services: IntegrationServices };

type Env = Record<string, string | undefined>;

export const DEFAULT_RESOURCE_SERVER = "credentialtrack-api";
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const KMS_KEY_ARN = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):[0-9]{12}:key\/[A-Za-z0-9-]{1,128}$/;
const USER_POOL_ID = /^([a-z]{2}(-[a-z]+)+-\d)_[0-9A-Za-z]{1,40}$/;
const RESOURCE_SERVER = /^[a-z][a-z0-9-]{1,63}$/;

export function resolveIntegrations(
  env: Env = process.env,
  deps: { kmsSend?: KmsSend; cognitoSend?: CognitoSend } = {},
): IntegrationsResolution {
  const driver = env.INTEGRATIONS_DRIVER?.trim() ?? "";
  if (driver === "" || driver === "off") return { status: "disabled" };

  const problems: string[] = [];
  const resourceServer =
    env.INTEGRATIONS_COGNITO_RESOURCE_SERVER?.trim() || DEFAULT_RESOURCE_SERVER;
  if (!RESOURCE_SERVER.test(resourceServer)) {
    problems.push("INTEGRATIONS_COGNITO_RESOURCE_SERVER must be lower-case letters, digits and -");
  }

  if (driver === "fake") {
    if (env.NODE_ENV === "production") {
      problems.push("INTEGRATIONS_DRIVER=fake is not allowed in production");
    }
    const fakeKey = env.INTEGRATIONS_FAKE_KMS_KEY ?? "";
    if (fakeKey.length < 32) {
      problems.push("INTEGRATIONS_FAKE_KMS_KEY must be at least 32 characters");
    }
    if (problems.length > 0) return { status: "misconfigured", problems };
    return {
      status: "ready",
      services: {
        driver: "fake",
        kms: new FakeKms(fakeKey),
        cognito: fakeCognitoFor(resourceServer),
        resourceServer,
      },
    };
  }

  if (driver === "aws") {
    const region = env.INTEGRATIONS_AWS_REGION?.trim() ?? "";
    const keyArn = env.INTEGRATIONS_KMS_KEY_ARN?.trim() ?? "";
    const userPoolId = env.INTEGRATIONS_COGNITO_USER_POOL_ID?.trim() ?? "";
    const regionOk = REGION.test(region);
    if (!regionOk) {
      problems.push("INTEGRATIONS_AWS_REGION must be an AWS region such as ap-southeast-2");
    }
    const arn = KMS_KEY_ARN.exec(keyArn);
    if (!arn) {
      problems.push("INTEGRATIONS_KMS_KEY_ARN must be a KMS key ARN (not an alias)");
    } else if (regionOk && arn[1] !== region) {
      problems.push("INTEGRATIONS_KMS_KEY_ARN must be in INTEGRATIONS_AWS_REGION");
    }
    const pool = USER_POOL_ID.exec(userPoolId);
    if (!pool) {
      problems.push(
        "INTEGRATIONS_COGNITO_USER_POOL_ID must be a user pool id such as <region>_<id>",
      );
    } else if (regionOk && pool[1] !== region) {
      problems.push("INTEGRATIONS_COGNITO_USER_POOL_ID must be in INTEGRATIONS_AWS_REGION");
    }
    if (problems.length > 0) return { status: "misconfigured", problems };
    return {
      status: "ready",
      services: {
        driver: "aws",
        kms: createAwsKmsDataKeyGenerator(deps.kmsSend ?? createKmsClient(region), keyArn),
        cognito: createAwsCognitoClientAdmin(deps.cognitoSend ?? createCognitoClient(region), {
          userPoolId,
          resourceServer,
        }),
        resourceServer,
      },
    };
  }

  return { status: "misconfigured", problems: ["INTEGRATIONS_DRIVER must be off, fake or aws"] };
}

// The fake Cognito keeps its clients in memory: one instance per process (and resource server).
const fakeCognitos = new Map<string, FakeCognito>();
function fakeCognitoFor(resourceServer: string): FakeCognito {
  let fake = fakeCognitos.get(resourceServer);
  if (!fake) fakeCognitos.set(resourceServer, (fake = new FakeCognito(resourceServer)));
  return fake;
}

let cached: IntegrationsResolution | undefined;

/**
 * The configured integration services, or null when the feature is off or misconfigured
 * (callers then show "Integrations are not configured"). Problems are logged once - variable
 * names, never values.
 */
export function getIntegrationServices(): IntegrationServices | null {
  if (cached === undefined) {
    cached = resolveIntegrations();
    if (cached.status === "misconfigured") {
      logger.error({ problems: cached.problems }, "Integrations are misconfigured and turned off");
    }
  }
  return cached.status === "ready" ? cached.services : null;
}

/** Tests: choose the services explicitly (null = off) or reset to the environment (undefined). */
export function setIntegrationServicesForTests(services: IntegrationServices | null | undefined) {
  cached =
    services === undefined
      ? undefined
      : services === null
        ? { status: "disabled" }
        : { status: "ready", services };
}
