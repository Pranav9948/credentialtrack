import "server-only";
import { errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { ACCESS_TOKEN_MINUTES } from "../cognito";
import { safeErrorInfo } from "./errors";
import {
  AUTOMATION_ROUTES,
  AUTOMATION_SCOPES,
  isAutomationRouteKey,
} from "../../automation/routes";
import { API_ROUTES, API_SCOPES, isApiRouteKey } from "./routes";

/**
 * Machine-to-machine token checks (Stage 13.7, design 4.3). Runs BEFORE the API service and has
 * no database access: whether the integration may still do this is decided by the service on
 * every request, so an earlier "allow" never delays a revocation.
 *
 * First WHO is calling (otherwise "unauthenticated", 401): RS256 signature by our user pool, our
 * issuer, not expired and not older than a token can be, an access token, and the machine shape
 * (`client_id` equal to `sub`, no user name). Then WHAT it may do (otherwise "forbidden", 403):
 * the token must have the scope of THIS route.
 *
 * Stage 15.4: the Automation API routes (/automation/v1/*) accept ONLY the one configured
 * automation client (`automationClientId`) with an automation scope; that client is refused on
 * every integration route (/v1/*), even if its token somehow carried an integration scope. With no
 * automation client configured, every automation route is refused.
 */
/** Only for the issue time. The expiry is exact, here and again in the API service. */
export const CLOCK_TOLERANCE_SECONDS = 60;
const CLIENT_ID = /^[A-Za-z0-9_+]{1,128}$/;
const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;
/** Far larger than any machine token; refuses junk before any cryptography. */
const MAX_HEADER_LENGTH = 8192;

export type AuthorizerDecision =
  | { allowed: true; clientId: string; scopes: string[]; expiresAt: number }
  | { allowed: false; kind: "unauthenticated" | "forbidden"; reason: string };

/**
 * The token could not be checked (usually the keys could not be loaded), so it is neither good nor
 * bad. Thrown, not returned: API Gateway then refuses with a server error, not with 401 or 403.
 */
export class AuthorizerUnavailableError extends Error {
  /** `info`: the safe description of the original error, for the log. */
  constructor(readonly info: ReturnType<typeof safeErrorInfo>) {
    super("The token keys are not available");
    this.name = "AuthorizerUnavailableError";
  }
}

export interface AuthorizerDeps {
  /** https://cognito-idp.<region>.amazonaws.com/<user pool id> */
  issuer: string;
  /** Scope prefix, e.g. credentialtrack-api */
  resourceServer: string;
  /** The user pool's public keys (jose createRemoteJWKSet; tests use a local set). */
  keys: JWTVerifyGetKey;
  /** The Cognito app client id of the automation client (n8n); unset: no automation access. */
  automationClientId?: string;
  now?: () => Date;
}

const unauthenticated = (reason: string): AuthorizerDecision => ({
  allowed: false,
  kind: "unauthenticated",
  reason,
});
const forbidden = (reason: string): AuthorizerDecision => ({
  allowed: false,
  kind: "forbidden",
  reason,
});

/** jose errors that say the TOKEN is bad. All others mean we could not check it. */
function isTokenError(error: unknown): boolean {
  if (!(error instanceof errors.JOSEError)) return false;
  return (
    /^ERR_(JWT|JWS)_/.test(error.code) ||
    error.code === "ERR_JOSE_ALG_NOT_ALLOWED" ||
    error.code === "ERR_JOSE_NOT_SUPPORTED" ||
    error.code === "ERR_JWKS_NO_MATCHING_KEY"
  );
}

const AUTOMATION_SCOPE_SET: ReadonlySet<string> = new Set(AUTOMATION_SCOPES);

/** The words of the token's `scope` claim under our resource server that are in `known`. */
function scopesOf(claim: unknown, prefix: string, known: ReadonlySet<string>): string[] {
  return [
    ...new Set(
      (typeof claim === "string" ? claim : "")
        .split(" ")
        .filter((s) => s.startsWith(prefix))
        .map((s) => s.slice(prefix.length))
        .filter((s) => known.has(s)),
    ),
  ];
}

export function createAuthorizer(deps: AuthorizerDeps) {
  const prefix = `${deps.resourceServer}/`;
  const automationClientId = deps.automationClientId || null;

  return async function authorize(input: {
    routeKey: unknown;
    authorization: unknown;
  }): Promise<AuthorizerDecision> {
    const header = input.authorization;
    if (typeof header !== "string" || header.length > MAX_HEADER_LENGTH) {
      return unauthenticated("no_bearer_token");
    }
    const token = BEARER.exec(header)?.[1];
    if (!token) return unauthenticated("no_bearer_token");

    const currentDate = deps.now?.() ?? new Date();
    let payload;
    try {
      ({ payload } = await jwtVerify(token, deps.keys, {
        algorithms: ["RS256"],
        issuer: deps.issuer,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        maxTokenAge: ACCESS_TOKEN_MINUTES * 60,
        requiredClaims: ["exp", "iat", "sub", "client_id", "token_use"],
        currentDate,
      }));
    } catch (error) {
      if (isTokenError(error)) {
        return unauthenticated((error as errors.JOSEError).code.toLowerCase());
      }
      throw new AuthorizerUnavailableError(safeErrorInfo(error));
    }
    // jwtVerify checked that both are numbers, but allows the clock tolerance for the expiry too.
    const expiresAt = Math.min(payload.exp!, payload.iat! + ACCESS_TOKEN_MINUTES * 60);
    if (expiresAt * 1000 <= currentDate.getTime()) return unauthenticated("err_jwt_expired");

    if (payload.token_use !== "access") return unauthenticated("not_an_access_token");
    const clientId = payload.client_id;
    if (typeof clientId !== "string" || !CLIENT_ID.test(clientId) || payload.sub !== clientId) {
      return unauthenticated("not_a_machine_token");
    }
    if ("username" in payload || "cognito:username" in payload) {
      return unauthenticated("not_a_machine_token");
    }

    const isAutomationClient = automationClientId !== null && clientId === automationClientId;
    if (isAutomationRouteKey(input.routeKey)) {
      if (!isAutomationClient) return forbidden("not_the_automation_client");
      const scopes = scopesOf(payload.scope, prefix, AUTOMATION_SCOPE_SET);
      const needed = AUTOMATION_ROUTES[input.routeKey].scope;
      if (scopes.length === 0 || (needed !== null && !scopes.includes(needed))) {
        return forbidden("insufficient_scope");
      }
      return { allowed: true, clientId, scopes, expiresAt };
    }
    if (!isApiRouteKey(input.routeKey)) return forbidden("unknown_route");
    if (isAutomationClient) return forbidden("automation_client_not_allowed");
    const scopes = scopesOf(payload.scope, prefix, API_SCOPES);
    const needed = API_ROUTES[input.routeKey].scope;
    if (scopes.length === 0 || (needed !== null && !scopes.includes(needed))) {
      return forbidden("insufficient_scope");
    }
    return { allowed: true, clientId, scopes, expiresAt };
  };
}
