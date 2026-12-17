import { describe, expect, it, vi } from "vitest";
import { callerOf, createApiHandler, toApiRequest } from "@/lambda/integration-api";
import { authorizerSettings, createAuthorizerHandler } from "@/lambda/integration-authorizer";
import { AwsConfigError } from "@/lambda/aws-runtime";
import { AuthorizerUnavailableError } from "@/server/integrations/api/authorizer";
import { safeErrorInfo } from "@/server/integrations/api/errors";
import type { ApiService } from "@/server/integrations/api/service";
import { captureLogs } from "@/server/log/logger";

/** Stage 13.7: the two Lambda entry files. Event shapes: HTTP API, payload format 2.0. */
const EVENT = {
  routeKey: "POST /v1/events/{eventId}/replay",
  rawQueryString: "a=1&a=2",
  headers: { "Idempotency-Key": "k-1", "x-client-id": "forged" },
  pathParameters: { eventId: "e-1" },
  body: Buffer.from("{}").toString("base64"),
  isBase64Encoded: true,
  requestContext: {
    requestId: "JKJaXmPLvHcESHA=",
    authorizer: {
      lambda: { clientId: "client1", scopes: "events.read events.replay", expiresAt: 1797500840 },
    },
  },
};

describe("external API Lambda", () => {
  it("translates the event and takes the caller only from the authorizer", () => {
    const r = toApiRequest(EVENT);
    expect(r).toMatchObject({
      routeKey: EVENT.routeKey,
      pathParameters: { eventId: "e-1" },
      caller: {
        clientId: "client1",
        scopes: ["events.read", "events.replay"],
        expiresAt: 1797500840,
      },
      requestId: "JKJaXmPLvHcESHA=",
    });
    expect(r.headers.get("idempotency-key")).toBe("k-1");
    expect(r.query.getAll("a")).toEqual(["1", "2"]);
    expect(Buffer.from(r.rawBody).toString()).toBe("{}");
  });

  it.each([
    undefined,
    {},
    { lambda: null },
    { lambda: { clientId: "client1", expiresAt: 1797500840 } },
    { lambda: { clientId: "a b", scopes: "events.read", expiresAt: 1797500840 } },
    { lambda: { clientId: ["client1"], scopes: "events.read", expiresAt: 1797500840 } },
    { lambda: { clientId: "client1", scopes: "events.read" } },
    { lambda: { clientId: "client1", scopes: "events.read", expiresAt: "" } },
    { lambda: { clientId: "client1", scopes: "events.read", expiresAt: "never" } },
    { lambda: { clientId: "client1", scopes: "events.read", expiresAt: -1 } },
  ])("has no caller without a valid authorizer result (%j)", (authorizer) => {
    const headers = { authorization: "Bearer x", "x-client-id": "client1" };
    expect(callerOf({ headers, requestContext: { authorizer } })).toBeNull();
    expect(toApiRequest({}).requestId).toBe("unknown");
  });

  it("accepts the expiry as a number or as text", () => {
    const lambda = { clientId: "client1", scopes: "events.read", expiresAt: "1797500840" };
    expect(callerOf({ requestContext: { authorizer: { lambda } } })?.expiresAt).toBe(1797500840);
  });

  it("returns the service's answer", async () => {
    const service: ApiService = {
      handle: vi.fn(async () => ({ status: 202, headers: { a: "b" }, body: { data: 1 } })),
    };
    expect(await createApiHandler(async () => service)(EVENT)).toEqual({
      statusCode: 202,
      headers: { a: "b" },
      body: '{"data":1}',
    });
  });

  it("answers 503 when it is not configured, and logs the setting's name only", async () => {
    const handler = createApiHandler(async () => {
      throw new AwsConfigError("DATABASE_URL", "postgres://user:pw@host/db is wrong");
    });
    const { result, text } = await captureLogs(() => handler(EVENT));
    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body).error.code).toBe("temporarily_unavailable");
    expect(text).toContain("DATABASE_URL");
    expect(text).not.toContain("postgres://");
  });

  it("a failed start is logged with its class and code, never with its text", async () => {
    const handler = createApiHandler(async () => {
      throw Object.assign(new TypeError("password whsec_abc"), { code: "ENOTFOUND" });
    });
    const { result, text, lines } = await captureLogs(() => handler(EVENT));
    expect(result.statusCode).toBe(503);
    expect(lines[0]).toMatchObject({
      code: "startup_failed",
      errorType: "TypeError",
      errorCode: "ENOTFOUND",
    });
    expect(text + result.body).not.toContain("whsec_abc");
  });
});

describe("authorizer Lambda", () => {
  const POOL = {
    INTEGRATIONS_AWS_REGION: "ap-southeast-2",
    INTEGRATIONS_COGNITO_USER_POOL_ID: "ap-southeast-2_AbC123",
  };

  it("builds the issuer from the settings and refuses bad ones", () => {
    expect(authorizerSettings(POOL)).toMatchObject({
      issuer: "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_AbC123",
      resourceServer: "credentialtrack-api",
    });
    for (const bad of [
      {},
      { ...POOL, INTEGRATIONS_AWS_REGION: "evil.example/" },
      { ...POOL, INTEGRATIONS_AWS_REGION: "us-east-1" },
      { ...POOL, INTEGRATIONS_COGNITO_USER_POOL_ID: "../x" },
      { ...POOL, INTEGRATIONS_COGNITO_RESOURCE_SERVER: "A/B" },
    ]) {
      expect(() => authorizerSettings(bad)).toThrow(AwsConfigError);
    }
  });

  it("answers in the simple format; a refusal has no context and the token is not logged", async () => {
    const event = { routeKey: "GET /v1/me", headers: { authorization: "Bearer eyJabcdef.b.c" } };
    const allow = createAuthorizerHandler(() => async () => ({
      allowed: true,
      clientId: "client1",
      scopes: ["events.read", "members.read"],
      expiresAt: 1797500840,
    }));
    expect(await allow(event)).toEqual({
      isAuthorized: true,
      context: {
        clientId: "client1",
        scopes: "events.read members.read",
        expiresAt: 1797500840,
      },
    });
    for (const [kind, answer] of [
      ["unauthenticated", { errorMessage: "Unauthorized" }], // 401 at the gateway
      ["forbidden", { isAuthorized: false }], // 403 at the gateway
    ] as const) {
      const deny = createAuthorizerHandler(() => async () => ({
        allowed: false,
        kind,
        reason: "why",
      }));
      const { result, lines, text } = await captureLogs(() => deny(event));
      expect(result).toEqual(answer);
      expect(lines[0]).toMatchObject({ kind, reason: "why" });
      expect(text).not.toContain("eyJ");
    }
  });

  it("throws when the token cannot be checked: neither 401 nor 403, and no error text", async () => {
    const cause = Object.assign(new Error("secret text"), { code: "ERR_JWKS_TIMEOUT" });
    for (const error of [cause, new AuthorizerUnavailableError(safeErrorInfo(cause))]) {
      const down = createAuthorizerHandler(() => async () => {
        throw error;
      });
      const { result, lines, text } = await captureLogs(() =>
        down({ routeKey: "GET /v1/me" }).catch((e: unknown) => e),
      );
      expect(result).toBeInstanceOf(AuthorizerUnavailableError);
      expect(lines[0]).toMatchObject({
        code: "token_check_failed",
        errorCode: "ERR_JWKS_TIMEOUT",
      });
      // AWS writes the thrown error itself to the log.
      expect(text + JSON.stringify(result) + (result as Error).stack).not.toContain("secret text");
    }
  });
});
