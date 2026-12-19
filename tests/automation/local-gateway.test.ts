import { generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import type { HttpApiEvent, HttpApiResult } from "@/lambda/integration-api";
import {
  TOKEN_PATH,
  checkGatewaySettings,
  createLocalGateway,
  matchRoute,
  type GatewayRequest,
} from "@/server/automation/local-gateway";
import { AUTOMATION_ROUTES } from "@/server/automation/routes";

/** Stage 15.2: the local API Gateway + Cognito stand-in in front of the Automation API. */
const CLIENT = "localautomation0123456789abcdef";
const SECRET = "s".repeat(40);
const ISSUER = "http://localhost:4010/local-cognito";
const NOW = 1_797_500_000_000;

async function setup() {
  const seen: HttpApiEvent[] = [];
  let clock = NOW;
  const gateway = await createLocalGateway({
    settings: { clientId: CLIENT, clientSecret: SECRET, issuer: ISSUER },
    handler: async (event): Promise<HttpApiResult> => {
      seen.push(event);
      return { statusCode: 200, headers: { "content-type": "application/json" }, body: "{}" };
    },
    now: () => clock,
  });
  const tick = (ms: number) => void (clock += ms);
  return { gateway, seen, tick };
}

const form = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  ({
    method: "POST",
    path: TOKEN_PATH,
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: Buffer.from(new URLSearchParams(fields).toString()),
  }) satisfies GatewayRequest;
const basic = (id: string, secret: string) => ({
  authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
});

async function tokenOf(gateway: Awaited<ReturnType<typeof setup>>["gateway"], scope?: string) {
  const answer = await gateway.handle(
    form({ grant_type: "client_credentials", ...(scope ? { scope } : {}) }, basic(CLIENT, SECRET)),
  );
  expect(answer.status).toBe(200);
  return JSON.parse(answer.body).access_token as string;
}

const call = (path: string, token?: string, method = "GET") =>
  ({
    method,
    path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: Buffer.alloc(0),
  }) satisfies GatewayRequest;

describe("local gateway: token endpoint", () => {
  it("issues a 15-minute machine token with the automation scopes only", async () => {
    const { gateway } = await setup();
    const answer = await gateway.handle(
      form({ grant_type: "client_credentials" }, basic(CLIENT, SECRET)),
    );
    const body = JSON.parse(answer.body);
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 900 });
    const claims = JSON.parse(Buffer.from(body.access_token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({
      iss: ISSUER,
      sub: CLIENT,
      client_id: CLIENT,
      token_use: "access",
      scope: "credentialtrack-api/automation.jobs credentialtrack-api/automation.webhooks",
    });
    expect(claims.exp - claims.iat).toBe(900);
    expect(answer.headers["cache-control"]).toBe("no-store");
  });

  it("accepts the client in the form body too", async () => {
    const { gateway } = await setup();
    const answer = await gateway.handle(
      form({ grant_type: "client_credentials", client_id: CLIENT, client_secret: SECRET }),
    );
    expect(answer.status).toBe(200);
  });

  it.each([
    [
      "a wrong secret",
      form({ grant_type: "client_credentials" }, basic(CLIENT, `${SECRET}x`)),
      401,
    ],
    ["another client", form({ grant_type: "client_credentials" }, basic("other", SECRET)), 401],
    ["no client", form({ grant_type: "client_credentials" }), 401],
    ["another grant", form({ grant_type: "password" }, basic(CLIENT, SECRET)), 400],
    [
      "an integration scope",
      form(
        { grant_type: "client_credentials", scope: "credentialtrack-api/events.read" },
        basic(CLIENT, SECRET),
      ),
      400,
    ],
    [
      "a JSON body",
      { ...form({}, basic(CLIENT, SECRET)), headers: { "content-type": "application/json" } },
      400,
    ],
  ])("refuses %s", async (_name, request, status) => {
    const { gateway } = await setup();
    const answer = await gateway.handle(request as GatewayRequest);
    expect(answer.status).toBe(status);
    expect(answer.body).not.toContain("access_token");
  });
});

describe("local gateway: routes and authorizer", () => {
  it("knows exactly the five automation routes; anything else is 404 before any code", async () => {
    const { gateway, seen } = await setup();
    expect(Object.keys(AUTOMATION_ROUTES)).toHaveLength(5);
    expect(matchRoute("POST", "/automation/v1/jobs/overdue-training/run")).toEqual({
      routeKey: "POST /automation/v1/jobs/{job}/run",
      pathParameters: { job: "overdue-training" },
    });
    for (const [method, path] of [
      ["GET", "/v1/me"],
      ["GET", "/automation/v1/jobs/x/run"],
      ["POST", "/automation/v1/health"],
      ["POST", "/automation/v1/jobs/a/b/run"],
      ["GET", "/"],
    ]) {
      expect((await gateway.handle(call(path, undefined, method))).status, path).toBe(404);
    }
    expect(seen).toEqual([]);
  });

  it("401 without a token, with junk, or with a token signed by another key", async () => {
    const { gateway, seen } = await setup();
    const other = await generateKeyPair("RS256");
    const forged = await new SignJWT({
      client_id: CLIENT,
      token_use: "access",
      scope: "credentialtrack-api/automation.jobs",
    })
      .setProtectedHeader({ alg: "RS256", kid: "x" })
      .setIssuer(ISSUER)
      .setSubject(CLIENT)
      .setIssuedAt(NOW / 1000)
      .setExpirationTime(NOW / 1000 + 600)
      .sign(other.privateKey);
    for (const token of [undefined, "a.b.c", forged]) {
      const answer = await gateway.handle(call("/automation/v1/health", token));
      expect(answer).toMatchObject({ status: 401, body: '{"message":"Unauthorized"}' });
    }
    expect(seen).toEqual([]);
  });

  it("401 for an expired token", async () => {
    const { gateway, tick } = await setup();
    const token = await tokenOf(gateway);
    tick(16 * 60_000);
    expect((await gateway.handle(call("/automation/v1/health", token))).status).toBe(401);
  });

  it("403 for a token without the route's scope", async () => {
    const { gateway, seen } = await setup();
    const jobsOnly = await tokenOf(gateway, "credentialtrack-api/automation.jobs");
    const answer = await gateway.handle(
      call("/automation/v1/webhook-deliveries/claim", jobsOnly, "POST"),
    );
    expect(answer).toMatchObject({ status: 403, body: '{"message":"Forbidden"}' });
    expect(seen).toEqual([]);
  });

  it("passes the authorizer's result and path values to the Automation API handler", async () => {
    const { gateway, seen } = await setup();
    const token = await tokenOf(gateway);
    const answer = await gateway.handle({
      ...call("/automation/v1/jobs/overdue-training/run", token, "POST"),
      headers: {
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": "run:2026-12-19",
        "content-type": "application/json",
      },
      body: Buffer.from('{"batchSize":5}'),
    });
    expect(answer.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      routeKey: "POST /automation/v1/jobs/{job}/run",
      pathParameters: { job: "overdue-training" },
      body: '{"batchSize":5}',
      headers: { "idempotency-key": "run:2026-12-19" },
      requestContext: {
        authorizer: {
          lambda: {
            clientId: CLIENT,
            scopes: "automation.jobs automation.webhooks",
            expiresAt: NOW / 1000 + 900,
          },
        },
      },
    });
  });

  it("throttles each route like API Gateway: burst 20, then 10 per second", async () => {
    const { gateway, tick } = await setup();
    const token = await tokenOf(gateway);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      statuses.push((await gateway.handle(call("/automation/v1/health", token))).status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
    // Another route has its own bucket.
    expect(
      (await gateway.handle(call("/automation/v1/workflow-errors", token, "POST"))).status,
    ).toBe(200);
    tick(100); // one new request allowed per 100 ms
    expect((await gateway.handle(call("/automation/v1/health", token))).status).toBe(200);
    expect((await gateway.handle(call("/automation/v1/health", token))).status).toBe(429);
  });

  it("refuses bodies over 64 KB", async () => {
    const { gateway } = await setup();
    const answer = await gateway.handle({
      ...call("/automation/v1/workflow-errors", undefined, "POST"),
      body: Buffer.alloc(64 * 1024 + 1),
    });
    expect(answer.status).toBe(413);
  });

  it("settings: a real client id, a long secret, an issuer on this machine", () => {
    const ok = { clientId: CLIENT, clientSecret: SECRET, issuer: ISSUER };
    expect(() => checkGatewaySettings(ok)).not.toThrow();
    expect(() => checkGatewaySettings({ ...ok, clientId: "" })).toThrow();
    expect(() => checkGatewaySettings({ ...ok, clientSecret: "short" })).toThrow();
    expect(() => checkGatewaySettings({ ...ok, issuer: "https://cognito.example.com" })).toThrow();
  });
});
