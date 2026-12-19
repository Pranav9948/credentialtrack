import "server-only";
import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { createAuthorizerHandler } from "@/lambda/integration-authorizer";
import type { HttpApiEvent, HttpApiResult } from "@/lambda/integration-api";
import { createAuthorizer } from "../integrations/api/authorizer";
import { ACCESS_TOKEN_MINUTES } from "../integrations/cognito";
import { AUTOMATION_ROUTES, AUTOMATION_SCOPES, type AutomationRouteKey } from "./routes";

/**
 * LOCAL stand-in for API Gateway + Cognito in front of the Automation API (Stage 15.2), so the
 * local n8n can call the API exactly as it will in AWS - never around it:
 *
 *   n8n --(client credentials)--> POST /oauth2/token          (local token issuer, like Cognito)
 *   n8n --(Bearer token)--------> /automation/v1/*            (route table -> throttle ->
 *                                  the REAL authorizer -> the REAL Automation API handler)
 *
 * - Tokens: RS256, signed with a key pair made at start-up (never stored; a restart invalidates
 *   every token), same claims as a Cognito machine token, 15 minutes. Only the ONE configured
 *   local client gets a token, and only with the two automation scopes.
 * - The authorizer and the handler are the Stage 15.4 code, unchanged: same scope checks, same
 *   "only the automation client" rule, same DynamoDB-style per-route limits (in-memory fake).
 * - Like API Gateway: unknown routes 404 before any code runs; 10 requests/second, burst 20, per
 *   route; 401/403 bodies `{"message": ...}`.
 * Development only: the script refuses NODE_ENV=production and listens on 127.0.0.1 only.
 */
export const LOCAL_RESOURCE_SERVER = "credentialtrack-api";
export const TOKEN_PATH = "/oauth2/token";
const MAX_BODY_BYTES = 64 * 1024;
const THROTTLE = { ratePerSecond: 10, burst: 20 };

export interface LocalGatewaySettings {
  /** The local automation client (like a Cognito app client id). */
  clientId: string;
  /** Its secret (at least 32 characters). Never logged. */
  clientSecret: string;
  /** Token issuer, e.g. http://localhost:4010/local-cognito */
  issuer: string;
}

export interface GatewayRequest {
  method: string;
  /** Path without the query string. */
  path: string;
  headers: Record<string, string | undefined>;
  body: Buffer;
}
export interface GatewayResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const CLIENT_ID = /^[A-Za-z0-9_+]{1,128}$/;

export function checkGatewaySettings(s: LocalGatewaySettings): void {
  if (!CLIENT_ID.test(s.clientId)) throw new Error("AUTOMATION_LOCAL_CLIENT_ID is not valid");
  if (typeof s.clientSecret !== "string" || s.clientSecret.length < 32) {
    throw new Error("AUTOMATION_LOCAL_CLIENT_SECRET must be at least 32 characters");
  }
  let url: URL;
  try {
    url = new URL(s.issuer);
  } catch {
    throw new Error("The token issuer must be a URL");
  }
  if (!["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("The local token issuer must be on this machine");
  }
}

/** Route templates -> regular expressions (`{name}` matches one path segment). */
const ROUTES = (Object.keys(AUTOMATION_ROUTES) as AutomationRouteKey[]).map((routeKey) => {
  const [method, template] = routeKey.split(" ");
  const names: string[] = [];
  const pattern = template.replace(/\{([A-Za-z]+)\}/g, (_, name: string) => {
    names.push(name);
    return "([^/]+)";
  });
  return { routeKey, method, regex: new RegExp(`^${pattern}$`), names };
});

export function matchRoute(method: string, path: string) {
  for (const r of ROUTES) {
    if (r.method !== method) continue;
    const m = r.regex.exec(path);
    if (!m) continue;
    const pathParameters: Record<string, string> = {};
    r.names.forEach((name, i) => {
      pathParameters[name] = decodeURIComponent(m[i + 1]);
    });
    return { routeKey: r.routeKey, pathParameters };
  }
  return null;
}

const json = (status: number, body: unknown, extra: Record<string, string> = {}) => ({
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  body: JSON.stringify(body),
});

/** Constant-time comparison of two strings of any length. */
function same(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

export async function createLocalGateway(deps: {
  settings: LocalGatewaySettings;
  /** The Automation API Lambda handler (createAutomationHandler). */
  handler: (event: HttpApiEvent) => Promise<HttpApiResult>;
  now?: () => number;
}) {
  checkGatewaySettings(deps.settings);
  const { clientId, clientSecret, issuer } = deps.settings;
  const now = deps.now ?? Date.now;
  const prefix = `${LOCAL_RESOURCE_SERVER}/`;
  const allowedScopes = AUTOMATION_SCOPES.map((s) => `${prefix}${s}`);

  const pair = await generateKeyPair("RS256");
  const privateKey: CryptoKey = pair.privateKey;
  const kid = randomUUID();
  const jwk = { ...(await exportJWK(pair.publicKey)), kid, alg: "RS256", use: "sig" };
  const authorize = createAuthorizerHandler(() =>
    createAuthorizer({
      issuer,
      resourceServer: LOCAL_RESOURCE_SERVER,
      keys: createLocalJWKSet({ keys: [jwk] }),
      automationClientId: clientId,
      now: () => new Date(now()),
    }),
  );

  // API Gateway-style throttling: one token bucket per route.
  const buckets = new Map<string, { tokens: number; at: number }>();
  function throttled(routeKey: string): boolean {
    const t = now();
    const b = buckets.get(routeKey) ?? { tokens: THROTTLE.burst, at: t };
    b.tokens = Math.min(THROTTLE.burst, b.tokens + ((t - b.at) / 1000) * THROTTLE.ratePerSecond);
    b.at = t;
    buckets.set(routeKey, b);
    if (b.tokens < 1) return true;
    b.tokens -= 1;
    return false;
  }

  /** POST /oauth2/token - client credentials only, like the Cognito token endpoint. */
  async function token(request: GatewayRequest): Promise<GatewayResponse> {
    const type = (request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded") {
      return json(400, { error: "invalid_request" });
    }
    const form = new URLSearchParams(request.body.toString("utf8"));
    let id = form.get("client_id") ?? "";
    let secret = form.get("client_secret") ?? "";
    const basic = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(request.headers.authorization ?? "");
    if (basic) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon > 0) {
        id = decodeURIComponent(decoded.slice(0, colon));
        secret = decodeURIComponent(decoded.slice(colon + 1));
      }
    }
    if (!same(id, clientId) || !same(secret, clientSecret)) {
      return json(401, { error: "invalid_client" });
    }
    if (form.get("grant_type") !== "client_credentials") {
      return json(400, { error: "unsupported_grant_type" });
    }
    const asked = (form.get("scope") ?? "").split(/\s+/).filter(Boolean);
    if (asked.some((s) => !allowedScopes.includes(s))) return json(400, { error: "invalid_scope" });
    const scope = (asked.length > 0 ? asked : allowedScopes).join(" ");
    const iat = Math.floor(now() / 1000);
    const accessToken = await new SignJWT({
      client_id: clientId,
      token_use: "access",
      scope,
      jti: randomUUID(),
    })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer(issuer)
      .setSubject(clientId)
      .setIssuedAt(iat)
      .setExpirationTime(iat + ACCESS_TOKEN_MINUTES * 60)
      .sign(privateKey);
    return json(200, {
      access_token: accessToken,
      expires_in: ACCESS_TOKEN_MINUTES * 60,
      token_type: "Bearer",
    });
  }

  return {
    async handle(request: GatewayRequest): Promise<GatewayResponse> {
      if (request.body.byteLength > MAX_BODY_BYTES) {
        return json(413, { message: "Request Entity Too Large" });
      }
      if (request.method === "POST" && request.path === TOKEN_PATH) return token(request);

      const match = matchRoute(request.method, request.path);
      if (!match) return json(404, { message: "Not Found" });
      if (throttled(match.routeKey)) return json(429, { message: "Too Many Requests" });

      const headers = Object.fromEntries(
        Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]),
      );
      let decision;
      try {
        decision = await authorize({ routeKey: match.routeKey, headers });
      } catch {
        return json(500, { message: "Internal Server Error" });
      }
      if ("errorMessage" in decision) return json(401, { message: "Unauthorized" });
      if (!decision.isAuthorized) return json(403, { message: "Forbidden" });

      const requestId = randomUUID();
      const result = await deps.handler({
        routeKey: match.routeKey,
        headers,
        pathParameters: match.pathParameters,
        body: request.body.toString("utf8"),
        isBase64Encoded: false,
        requestContext: { requestId, authorizer: { lambda: decision.context } },
      });
      return { status: result.statusCode, headers: result.headers, body: result.body };
    },
  };
}
