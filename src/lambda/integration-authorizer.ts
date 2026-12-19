import { createRemoteJWKSet } from "jose";
import {
  AuthorizerUnavailableError,
  createAuthorizer,
  type AuthorizerDecision,
  type AuthorizerDeps,
} from "@/server/integrations/api/authorizer";
import { safeErrorInfo } from "@/server/integrations/api/errors";
import { logger } from "@/server/log/logger";
import { AwsConfigError } from "./aws-runtime";

/**
 * Lambda authorizer of the external API (Stage 13.7) - SOURCE only; wired and deployed in 13.8.
 * HTTP API REQUEST authorizer, payload format 2.0, simple response. Outside the VPC; no database,
 * no secrets. Settings: INTEGRATIONS_AWS_REGION, INTEGRATIONS_COGNITO_USER_POOL_ID and
 * INTEGRATIONS_COGNITO_RESOURCE_SERVER (optional, like in the web app). Stage 15.4:
 * AUTOMATION_COGNITO_CLIENT_ID (optional) - the automation client (n8n); unset: the Automation
 * API routes refuse everyone.
 *
 * Answers (AWS: "Control access to HTTP APIs with AWS Lambda authorizers"):
 *   - no token, or a bad or expired one: `{ errorMessage: "Unauthorized" }` -> 401;
 *   - a good token without the scope of this route: `{ isAuthorized: false }` -> 403;
 *   - the token could not be checked (keys or settings): throws -> a server error.
 *
 * IMPORTANT for 13.8: AWS allows the 401 answer only for an authorizer WITHOUT identity sources,
 * and then nothing is cached. So no result is ever reused for another route, caller or time.
 */
type Env = Record<string, string | undefined>;

export interface AuthorizerEvent {
  routeKey?: string;
  headers?: Record<string, string | undefined>;
}
export type AuthorizerResult =
  | { errorMessage: "Unauthorized" }
  | { isAuthorized: false }
  | { isAuthorized: true; context: { clientId: string; scopes: string; expiresAt: number } };

const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const POOL = /^([a-z]{2}(?:-[a-z]+)+-\d)_[0-9A-Za-z]{1,40}$/;
const RESOURCE_SERVER = /^[a-z][a-z0-9-]{1,63}$/;
const CLIENT_ID = /^[A-Za-z0-9_+]{1,128}$/;

export function authorizerSettings(env: Env): AuthorizerDeps {
  const region = env.INTEGRATIONS_AWS_REGION?.trim() ?? "";
  const pool = env.INTEGRATIONS_COGNITO_USER_POOL_ID?.trim() ?? "";
  const resourceServer = env.INTEGRATIONS_COGNITO_RESOURCE_SERVER?.trim() || "credentialtrack-api";
  const problem = (name: string) => new AwsConfigError(name, `${name} is missing or not valid`);
  if (!REGION.test(region)) throw problem("INTEGRATIONS_AWS_REGION");
  if (POOL.exec(pool)?.[1] !== region) throw problem("INTEGRATIONS_COGNITO_USER_POOL_ID");
  if (!RESOURCE_SERVER.test(resourceServer)) {
    throw problem("INTEGRATIONS_COGNITO_RESOURCE_SERVER");
  }
  const automationClientId = env.AUTOMATION_COGNITO_CLIENT_ID?.trim() || undefined;
  if (automationClientId !== undefined && !CLIENT_ID.test(automationClientId)) {
    throw problem("AUTOMATION_COGNITO_CLIENT_ID");
  }
  const issuer = `https://cognito-idp.${region}.amazonaws.com/${pool}`;
  return {
    issuer,
    resourceServer,
    automationClientId,
    keys: createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { timeoutDuration: 3000 }),
  };
}

type Authorize = (input: {
  routeKey: unknown;
  authorization: unknown;
}) => Promise<AuthorizerDecision>;

export function createAuthorizerHandler(getAuthorize: () => Authorize) {
  const log = logger.child({ component: "integration-authorizer" });
  return async (event: AuthorizerEvent): Promise<AuthorizerResult> => {
    let decision: AuthorizerDecision;
    try {
      decision = await getAuthorize()({
        routeKey: event.routeKey,
        authorization: event.headers?.authorization,
      });
    } catch (error) {
      const message = "The authorizer could not check the request";
      if (error instanceof AwsConfigError) {
        log.error({ code: error.code }, message);
        throw error;
      }
      // AWS writes a thrown error to the log, so only our own error with its fixed text leaves.
      const unavailable =
        error instanceof AuthorizerUnavailableError
          ? error
          : new AuthorizerUnavailableError(safeErrorInfo(error));
      log.error({ code: "token_check_failed", ...unavailable.info }, message);
      throw unavailable;
    }
    if (!decision.allowed) {
      log.info(
        { kind: decision.kind, reason: decision.reason },
        "Request refused by the authorizer",
      );
      return decision.kind === "unauthenticated"
        ? { errorMessage: "Unauthorized" }
        : { isAuthorized: false };
    }
    return {
      isAuthorized: true,
      context: {
        clientId: decision.clientId,
        scopes: decision.scopes.join(" "),
        expiresAt: decision.expiresAt,
      },
    };
  };
}

let shared: Authorize | undefined;
export const handler = createAuthorizerHandler(
  () => (shared ??= createAuthorizer(authorizerSettings(process.env))),
);
