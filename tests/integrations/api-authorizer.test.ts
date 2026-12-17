import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApiHandler } from "@/lambda/integration-api";
import { createAuthorizerHandler } from "@/lambda/integration-authorizer";
import { AuthorizerUnavailableError, createAuthorizer } from "@/server/integrations/api/authorizer";
import { SCOPE_PERMISSIONS } from "@/server/integrations/api/access";
import { API_ROUTES, API_SCOPES, type ApiRouteKey } from "@/server/integrations/api/routes";
import { createApiService } from "@/server/integrations/api/service";
import type { ApiStore } from "@/server/integrations/api/store";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { INTEGRATION_SCOPES } from "@/server/db/schema";

/** Stage 13.7 (design test 13): machine tokens signed with local test keys. No network. */
const ISSUER = "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_TestPool1";
const CLIENT = "4abcdefghijklmnopqrstuvwxy";
const NOW = 1_797_500_000;
const PREFIX = "credentialtrack-api/";

let good: CryptoKey;
let other: CryptoKey;
let authorize: ReturnType<typeof createAuthorizer>;
/** Seconds since 1970; a test may move it. */
let clock = NOW;
beforeEach(() => void (clock = NOW));

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  good = pair.privateKey;
  other = (await generateKeyPair("RS256")).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  authorize = createAuthorizer({
    issuer: ISSUER,
    resourceServer: "credentialtrack-api",
    keys: createLocalJWKSet({ keys: [jwk] }),
    now: () => new Date(clock * 1000),
  });
});

const CLAIMS = {
  iss: ISSUER,
  sub: CLIENT,
  client_id: CLIENT,
  token_use: "access",
  scope: `${PREFIX}events.read ${PREFIX}members.read`,
  iat: NOW - 60,
  exp: NOW + 840,
  jti: "j1",
};

/** A token; `undefined` removes a claim. */
const sign = (claims: Record<string, unknown> = {}, key = good, kid = "k1") =>
  new SignJWT({ ...CLAIMS, ...claims }).setProtectedHeader({ alg: "RS256", kid }).sign(key);

const ask = async (token: string, routeKey: unknown = "GET /v1/events") =>
  authorize({ routeKey, authorization: `Bearer ${token}` });

describe("external API authorizer", () => {
  it("accepts a machine token with the route's scope and returns client id, scopes and expiry", async () => {
    expect(await ask(await sign())).toEqual({
      allowed: true,
      clientId: CLIENT,
      scopes: ["events.read", "members.read"],
      expiresAt: CLAIMS.exp,
    });
  });

  it.each([
    ["expired", { iat: NOW - 1000, exp: NOW - 61 }],
    ["that expired one second ago", { iat: NOW - 800, exp: NOW - 1 }],
    ["that expires now", { iat: NOW - 800, exp: NOW }],
    ["that should have expired by its age", { iat: NOW - 901, exp: NOW + 3600 }],
    ["issued in the future", { iat: NOW + 120 }],
    ["older than a token can be", { iat: NOW - 1000, exp: NOW + 3600 }],
    ["without expiry", { exp: undefined }],
    ["without issue time", { iat: undefined }],
    ["of another issuer", { iss: `${ISSUER}x` }],
    ["that is an id token", { token_use: "id" }],
    ["of a user (sub is not the client)", { sub: "4f0c1a7e-0000-4000-8000-000000000001" }],
    ["of a user (user name present)", { username: "someone" }],
    ["without a client id", { client_id: undefined }],
    ["with an unsafe client id", { client_id: "a b", sub: "a b" }],
  ])("does not know the caller of a token %s (401)", async (_name, claims) => {
    expect(await ask(await sign(claims))).toMatchObject({
      allowed: false,
      kind: "unauthenticated",
    });
  });

  it.each([
    ["without a scope claim", { scope: undefined }],
    ["with a scope list instead of text", { scope: [`${PREFIX}events.read`] }],
    ["without our prefix", { scope: "events.read" }],
    ["of another resource server", { scope: "other-api/events.read" }],
    ["with another route's scope only", { scope: `${PREFIX}members.read` }],
  ])("knows the caller but refuses a token %s (403)", async (_name, claims) => {
    expect(await ask(await sign(claims))).toEqual({
      allowed: false,
      kind: "forbidden",
      reason: "insufficient_scope",
    });
  });

  it("a bad token is 401 even when its scope is missing too", async () => {
    const token = await sign({ scope: undefined, iat: NOW - 800, exp: NOW - 1 });
    expect(await ask(token)).toMatchObject({ kind: "unauthenticated" });
  });

  it("allows 60 seconds of clock difference for the issue time only", async () => {
    expect((await ask(await sign({ iat: NOW + 30 }))).allowed).toBe(true);
    expect((await ask(await sign({ iat: NOW - 800, exp: NOW + 1 }))).allowed).toBe(true);
  });

  it("refuses wrong keys, changed tokens and other algorithms", async () => {
    expect((await ask(await sign({}, other))).allowed).toBe(false);
    expect((await ask(await sign({}, good, "unknown"))).allowed).toBe(false);

    const [h, , s] = (await sign()).split(".");
    const claims = Buffer.from(JSON.stringify({ ...CLAIMS, scope: `${PREFIX}events.replay` }));
    const changed = `${h}.${claims.toString("base64url")}.${s}`;
    expect((await ask(changed, "POST /v1/events/{eventId}/replay")).allowed).toBe(false);

    const hs = await new SignJWT(CLAIMS)
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      .sign(new TextEncoder().encode("x".repeat(32)));
    expect((await ask(hs)).allowed).toBe(false);
    const none = Buffer.from('{"alg":"none"}').toString("base64url");
    expect((await ask(`${none}.${claims.toString("base64url")}.x`)).allowed).toBe(false);
  });

  it.each([undefined, "", "Bearer", "Basic abc", "Bearer a.b", `Bearer ${"a".repeat(9000)}.b.c`])(
    "refuses the header %s",
    async (authorization) => {
      expect(await authorize({ routeKey: "GET /v1/events", authorization })).toEqual({
        allowed: false,
        kind: "unauthenticated",
        reason: "no_bearer_token",
      });
    },
  );

  it("each scope opens only its own routes; unknown routes are refused", async () => {
    for (const scope of API_SCOPES) {
      const token = await sign({ scope: PREFIX + scope });
      for (const key of Object.keys(API_ROUTES) as ApiRouteKey[]) {
        const needed = API_ROUTES[key].scope;
        expect([key, scope, (await ask(token, key)).allowed]).toEqual([
          key,
          scope,
          needed === null || needed === scope,
        ]);
      }
    }
    const token = await sign();
    for (const key of ["GET /v1/other", "$default", "toString", null, 5]) {
      expect(await ask(token, key)).toMatchObject({ kind: "forbidden", reason: "unknown_route" });
    }
  });

  it("throws, instead of refusing the token, when the keys cannot be loaded", async () => {
    const down = createAuthorizer({
      issuer: ISSUER,
      resourceServer: "credentialtrack-api",
      keys: () => Promise.reject(new TypeError("fetch failed")),
      now: () => new Date(NOW * 1000),
    });
    await expect(
      down({ routeKey: "GET /v1/events", authorization: `Bearer ${await sign()}` }),
    ).rejects.toBeInstanceOf(AuthorizerUnavailableError);
  });

  /**
   * 13.8 plans no cache at the gateway. These tests show that the API stays correct even if one is
   * switched on later, or has a wrong cache key: the authorizer's answer is kept and used again.
   */
  describe("an authorizer answer that was kept (simulated gateway cache)", () => {
    async function api() {
      const store: ApiStore = {
        snapshot: async () => ({
          clientStatus: "active",
          integrationId: "11111111-1111-4111-8111-111111111111",
          integrationStatus: "active",
          organizationId: "22222222-2222-4222-8222-222222222222",
          organizationStatus: "active",
          scopes: [...INTEGRATION_SCOPES],
          actingUserId: "33333333-3333-4333-8333-333333333333",
          actingMemberRole: "admin",
          actingMemberStatus: "active",
        }),
        transaction: (_context, run) =>
          run({ listEvents: async () => [], listMembers: async () => [] } as never),
      };
      const service = createApiService({
        store,
        edge: new FakeEdgeStore(),
        now: () => clock * 1000,
      });
      const handler = createApiHandler(async () => service);
      const answer = await createAuthorizerHandler(() => authorize)({
        routeKey: "GET /v1/events",
        headers: { authorization: `Bearer ${await sign({ scope: `${PREFIX}events.read` })}` },
      });
      if (!("context" in answer)) throw new Error("The token was refused");
      const kept = answer.context;
      return async (routeKey: string, context: object | undefined = kept) => {
        const r = await handler({ routeKey, requestContext: { authorizer: { lambda: context } } });
        return [r.statusCode, JSON.parse(r.body).error?.code];
      };
    }

    it("works until the token expires, and not one second longer", async () => {
      const send = await api();
      expect(await send("GET /v1/events")).toEqual([200, undefined]);
      clock = CLAIMS.exp - 1;
      expect(await send("GET /v1/events")).toEqual([200, undefined]);
      clock = CLAIMS.exp;
      expect(await send("GET /v1/events")).toEqual([401, "invalid_token"]);
    });

    it("opens no other route, although the integration itself has every scope", async () => {
      const send = await api();
      for (const [key, route] of Object.entries(API_ROUTES)) {
        if (route.scope === null || route.scope === "events.read") continue;
        expect([key, ...(await send(key))]).toEqual([key, 403, "insufficient_scope"]);
      }
    });

    it("is useless without its expiry", async () => {
      const send = await api();
      const context = { clientId: CLIENT, scopes: "events.read" };
      expect(await send("GET /v1/events", context)).toEqual([401, "invalid_token"]);
    });
  });

  it("the route table, the scope catalogue and the permission map cover the same scopes", () => {
    expect([...API_SCOPES].sort()).toEqual([...INTEGRATION_SCOPES].sort());
    expect(Object.keys(SCOPE_PERMISSIONS).sort()).toEqual([...INTEGRATION_SCOPES].sort());
  });
});
