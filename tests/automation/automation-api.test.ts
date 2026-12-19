import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { automationEmail, automationKms, createAutomationHandler } from "@/lambda/automation-api";
import { createAuthorizerHandler } from "@/lambda/integration-authorizer";
import { FakeEmailSender } from "@/server/automation/email";
import { deliveryBody } from "@/server/automation/deliveries";
import {
  AUTOMATION_JOBS,
  AUTOMATION_ROUTES,
  DEFAULT_AUTOMATION_RATE_LIMITS,
  automationRateSubject,
  type AutomationRouteKey,
} from "@/server/automation/routes";
import { createAutomationService, EMAIL_SEND_BUDGET_MS } from "@/server/automation/service";
import {
  AutomationCommitUnknownError,
  toJobBatch,
  type AutomationStore,
  type ClaimedDelivery,
  type FencedOutcome,
  type JobBegin,
} from "@/server/automation/store";
import { createAuthorizer } from "@/server/integrations/api/authorizer";
import { API_ROUTES } from "@/server/integrations/api/routes";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { rateKey } from "@/server/integrations/edge/store";
import {
  generateSigningSecret,
  sealOutgoingSigningSecret,
  sealSigningSecret,
} from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import { matchSignature, readSignedHeaders } from "@/server/integrations/webhooks/signature";

/**
 * Stage 15.4: the Automation API without a database (fake store, fake edge, fake KMS, local token
 * keys). The PostgreSQL side is tested in tests/db/automation-api.test.ts.
 */
const ISSUER = "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_TestPool1";
const AUTOMATION_CLIENT = "7automationclientid0000000";
const INTEGRATION_CLIENT = "4abcdefghijklmnopqrstuvwxy";
const NOW = 1_797_500_000;
const PREFIX = "credentialtrack-api/";
const RUN = "POST /automation/v1/jobs/{job}/run";
const CLAIM = "POST /automation/v1/webhook-deliveries/claim";
const RESULT = "POST /automation/v1/webhook-deliveries/{deliveryId}/result";
const ERRORS = "POST /automation/v1/workflow-errors";
const HEALTH = "GET /automation/v1/health";
const RUN_ID = "0b6d3f0e-1111-4aaa-8bbb-000000000001";
const ORG = "0b6d3f0e-2222-4aaa-8bbb-000000000002";
const ENDPOINT = "0b6d3f0e-3333-4aaa-8bbb-000000000003";
const SECRET = "0b6d3f0e-4444-4aaa-8bbb-000000000004";
const DELIVERY = "0b6d3f0e-5555-4aaa-8bbb-000000000005";
const TOKEN = "0b6d3f0e-6666-4aaa-8bbb-000000000006";
const KMS_KEY = "automation-unit-test-fake-kms-key-0123456789";

// ------------------------------------------------------------------------------ authorizer
describe("authorizer: automation client and routes", () => {
  let key: CryptoKey;
  let authorize: ReturnType<typeof createAuthorizer>;
  let noAutomation: ReturnType<typeof createAuthorizer>;

  beforeAll(async () => {
    const pair = await generateKeyPair("RS256");
    key = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    const base = {
      issuer: ISSUER,
      resourceServer: "credentialtrack-api",
      keys: createLocalJWKSet({ keys: [jwk] }),
      now: () => new Date(NOW * 1000),
    };
    authorize = createAuthorizer({ ...base, automationClientId: AUTOMATION_CLIENT });
    noAutomation = createAuthorizer(base);
  });

  const token = (client: string, scope: string) =>
    new SignJWT({
      iss: ISSUER,
      sub: client,
      client_id: client,
      token_use: "access",
      scope,
      iat: NOW - 60,
      exp: NOW + 840,
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .sign(key);
  const both = `${PREFIX}automation.jobs ${PREFIX}automation.webhooks`;

  it("accepts the automation client with the route's scope on every automation route", async () => {
    const t = await token(AUTOMATION_CLIENT, both);
    for (const routeKey of Object.keys(AUTOMATION_ROUTES)) {
      expect(await authorize({ routeKey, authorization: `Bearer ${t}` })).toEqual({
        allowed: true,
        clientId: AUTOMATION_CLIENT,
        scopes: ["automation.jobs", "automation.webhooks"],
        expiresAt: NOW + 840,
      });
    }
  });

  it("refuses a missing or wrong scope (403) and accepts either scope for health", async () => {
    const jobsOnly = await token(AUTOMATION_CLIENT, `${PREFIX}automation.jobs`);
    const hooksOnly = await token(AUTOMATION_CLIENT, `${PREFIX}automation.webhooks`);
    const ask = (t: string, routeKey: string) =>
      authorize({ routeKey, authorization: `Bearer ${t}` });
    expect(await ask(jobsOnly, CLAIM)).toMatchObject({ allowed: false, kind: "forbidden" });
    expect(await ask(jobsOnly, RESULT)).toMatchObject({ allowed: false, kind: "forbidden" });
    expect(await ask(hooksOnly, RUN)).toMatchObject({ allowed: false, kind: "forbidden" });
    expect(await ask(hooksOnly, ERRORS)).toMatchObject({ allowed: false, kind: "forbidden" });
    expect(await ask(jobsOnly, HEALTH)).toMatchObject({ allowed: true });
    expect(await ask(hooksOnly, HEALTH)).toMatchObject({ allowed: true });
    // Integration scopes, scopes of another resource server and look-alikes count for nothing.
    for (const scope of [
      `${PREFIX}events.read ${PREFIX}enrollments.write`,
      "other-api/automation.jobs",
      `${PREFIX}automation.jobs.extra`,
      `${PREFIX}automation`,
      "",
    ]) {
      expect(await ask(await token(AUTOMATION_CLIENT, scope), HEALTH)).toMatchObject({
        allowed: false,
        kind: "forbidden",
        reason: "insufficient_scope",
      });
    }
  });

  it("refuses every other client on automation routes, even with automation scopes", async () => {
    const t = await token(INTEGRATION_CLIENT, both);
    for (const routeKey of Object.keys(AUTOMATION_ROUTES)) {
      expect(await authorize({ routeKey, authorization: `Bearer ${t}` })).toEqual({
        allowed: false,
        kind: "forbidden",
        reason: "not_the_automation_client",
      });
    }
  });

  it("refuses the automation client on every integration route, even with integration scopes", async () => {
    const all = Object.values(API_ROUTES)
      .flatMap((r) => (r.scope ? [`${PREFIX}${r.scope}`] : []))
      .join(" ");
    const t = await token(AUTOMATION_CLIENT, `${all} ${both}`);
    for (const routeKey of Object.keys(API_ROUTES)) {
      expect(await authorize({ routeKey, authorization: `Bearer ${t}` })).toEqual({
        allowed: false,
        kind: "forbidden",
        reason: "automation_client_not_allowed",
      });
    }
    // Integration clients keep working on /v1.
    const integration = await token(INTEGRATION_CLIENT, `${PREFIX}events.read`);
    expect(
      await authorize({ routeKey: "GET /v1/events", authorization: `Bearer ${integration}` }),
    ).toMatchObject({ allowed: true, clientId: INTEGRATION_CLIENT, scopes: ["events.read"] });
  });

  it("refuses everyone on automation routes when no automation client is configured", async () => {
    const t = await token(AUTOMATION_CLIENT, both);
    expect(await noAutomation({ routeKey: HEALTH, authorization: `Bearer ${t}` })).toEqual({
      allowed: false,
      kind: "forbidden",
      reason: "not_the_automation_client",
    });
  });

  it("answers 401 without a token and 403 for a wrong client through the Lambda handler", async () => {
    const handler = createAuthorizerHandler(() => authorize);
    expect(await handler({ routeKey: RUN, headers: {} })).toEqual({ errorMessage: "Unauthorized" });
    expect(
      await handler({ routeKey: RUN, headers: { authorization: "Bearer not.a.token" } }),
    ).toEqual({ errorMessage: "Unauthorized" });
    const other = await token(INTEGRATION_CLIENT, both);
    expect(await handler({ routeKey: RUN, headers: { authorization: `Bearer ${other}` } })).toEqual(
      { isAuthorized: false },
    );
  });
});

// ------------------------------------------------------------------------------ service
type Calls = { begin: string[]; fenced: number[]; failed: string[]; results: unknown[] };

function fakeStore(overrides: Partial<AutomationStore> = {}): AutomationStore & { calls: Calls } {
  const calls: Calls = { begin: [], fenced: [], failed: [], results: [] };
  return {
    calls,
    ping: async () => {},
    beginJob: async (job, key): Promise<JobBegin> => {
      calls.begin.push(`${job}:${key}`);
      return { state: "started", runId: RUN_ID, execution: 1 };
    },
    runFencedJob: async (job, batchSize): Promise<FencedOutcome> => {
      calls.fenced.push(batchSize);
      return { finished: true, batch: { counts: { checked: 3, created: 2 }, more: false } };
    },
    failJob: async (_run, code) => {
      calls.failed.push(code);
      return true;
    },
    claimDeliveries: async () => [],
    deliverySecrets: async () => [],
    recordDeliveryResult: async (input) => {
      calls.results.push(input);
      return { status: "succeeded", nextAttemptAt: null };
    },
    recordWorkflowError: async () => true,
    claimEmails: async () => [],
    recordEmailResult: async () => ({ status: "sent" }),
    ...overrides,
  };
}

let clockMs: number;
beforeEach(() => void (clockMs = NOW * 1000));

function setup(
  options: {
    store?: Partial<AutomationStore>;
    edge?: FakeEdgeStore;
    kms?: FakeKms | null;
    email?: { sender: FakeEmailSender; appUrl: string } | null;
    limits?: Partial<Record<AutomationRouteKey, number>>;
  } = {},
) {
  const store = fakeStore(options.store);
  const edge = options.edge ?? new FakeEdgeStore();
  const service = createAutomationService({
    store,
    edge,
    automationClientId: AUTOMATION_CLIENT,
    kms: options.kms === undefined ? new FakeKms(KMS_KEY) : options.kms,
    email: options.email ?? null,
    limits: options.limits,
    now: () => clockMs,
  });
  const handler = createAutomationHandler(async () => service);
  return { store, edge, handler };
}

interface Call {
  routeKey: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  path?: Record<string, string>;
  client?: string | null;
  scopes?: string;
  expiresAt?: number;
}

async function call(handler: ReturnType<typeof setup>["handler"], c: Call) {
  const body = c.rawBody ?? (c.body === undefined ? undefined : JSON.stringify(c.body));
  const result = await handler({
    routeKey: c.routeKey,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...c.headers,
      // Callers can never pose as someone through headers: these are ignored.
      "x-client-id": INTEGRATION_CLIENT,
    },
    pathParameters: c.path,
    body,
    requestContext: {
      requestId: "req-1",
      authorizer:
        c.client === null
          ? undefined
          : {
              lambda: {
                clientId: c.client ?? AUTOMATION_CLIENT,
                scopes: c.scopes ?? "automation.jobs automation.webhooks",
                expiresAt: c.expiresAt ?? NOW + 600,
              },
            },
    },
  });
  return { status: result.statusCode, headers: result.headers, body: JSON.parse(result.body) };
}

const run = (job: string, key = "run:2026-12-19T06:00", extra: Partial<Call> = {}) =>
  ({ routeKey: RUN, path: { job }, headers: { "idempotency-key": key }, ...extra }) as Call;

describe("Automation API service: authentication and authorization", () => {
  it("refuses a request without the authorizer's result (401) and an expired token (401)", async () => {
    const { handler, store } = setup();
    expect(await call(handler, { ...run("certificate-reminders"), client: null })).toMatchObject({
      status: 401,
      body: { error: { code: "unauthorized", requestId: "req-1" } },
    });
    expect(await call(handler, { ...run("certificate-reminders"), expiresAt: NOW })).toMatchObject({
      status: 401,
    });
    expect(store.calls.begin).toEqual([]);
  });

  it("refuses another client (403) even if the authorizer let it through", async () => {
    const { handler, store } = setup();
    expect(
      await call(handler, { ...run("certificate-reminders"), client: INTEGRATION_CLIENT }),
    ).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    expect(store.calls.begin).toEqual([]);
  });

  it("refuses a token without the route's scope (403)", async () => {
    const { handler } = setup();
    const cases: [Call, string][] = [
      [run("certificate-reminders"), "automation.webhooks"],
      [{ routeKey: CLAIM, body: {} }, "automation.jobs"],
      [{ routeKey: RESULT, path: { deliveryId: DELIVERY }, body: {} }, "automation.jobs"],
      [{ routeKey: ERRORS, body: {} }, "automation.webhooks"],
      [{ routeKey: HEALTH }, "events.read enrollments.write"],
      [{ routeKey: HEALTH }, ""],
    ];
    for (const [c, scopes] of cases) {
      expect(await call(handler, { ...c, scopes })).toMatchObject({ status: 403 });
    }
  });

  it("answers 404 for an unknown route or job, before any database call", async () => {
    const { handler, store } = setup();
    expect(await call(handler, { routeKey: "GET /v1/me" })).toMatchObject({ status: 404 });
    expect(await call(handler, { routeKey: "ANY /{proxy+}" })).toMatchObject({ status: 404 });
    for (const job of ["drop-tables", "create_due_reminders", "", "__proto__", "toString"]) {
      expect(await call(handler, run(job))).toMatchObject({ status: 404 });
    }
    // The e-mail job exists only while the gate is open.
    expect(await call(handler, run("notification-emails"))).toMatchObject({ status: 404 });
    expect(store.calls.begin).toEqual([]);
  });

  it("health answers ok with either scope", async () => {
    const { handler } = setup();
    for (const scopes of ["automation.jobs", "automation.webhooks"]) {
      expect(await call(handler, { routeKey: HEALTH, scopes })).toMatchObject({
        status: 200,
        body: { ok: true },
      });
    }
  });
});

describe("Automation API service: validation", () => {
  it.each([
    ["no Idempotency-Key", { headers: {} }],
    ["a short Idempotency-Key", { headers: { "idempotency-key": "short" } }],
    ["an Idempotency-Key with spaces", { headers: { "idempotency-key": "run 2026-12-19" } }],
    ["a long Idempotency-Key", { headers: { "idempotency-key": "k".repeat(101) } }],
    ["an unknown field", { body: { batchSize: 10, sql: "x" } }],
    ["batchSize 0", { body: { batchSize: 0 } }],
    ["batchSize 1001", { body: { batchSize: 1001 } }],
    ["a fractional batchSize", { body: { batchSize: 1.5 } }],
    ["a text batchSize", { body: { batchSize: "10" } }],
    ["not JSON", { rawBody: "{batchSize:1" }],
    ["a body over 4 KB", { rawBody: JSON.stringify({ batchSize: 1, pad: "x".repeat(4100) }) }],
    [
      "the wrong content type",
      { body: { batchSize: 1 }, headers: { "content-type": "text/plain" } },
    ],
  ])("refuses a job run with %s (400) and starts nothing", async (_name, extra) => {
    const { handler, store } = setup();
    const base = run("certificate-reminders");
    const own = (extra as { headers?: Record<string, string> }).headers;
    // An empty headers object means: send no headers at all (no Idempotency-Key).
    const headers = own && Object.keys(own).length === 0 ? {} : { ...base.headers, ...own };
    const c = { ...base, ...extra, headers } as Call;
    expect(await call(handler, c)).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_request" } },
    });
    expect(store.calls.begin).toEqual([]);
  });

  it("uses batch size 500 by default and never more than a job's database limit", async () => {
    const { handler, store } = setup();
    await call(handler, run("certificate-reminders", "run:aaaaaaaa"));
    await call(handler, run("certificate-reminders", "run:bbbbbbbb", { body: { batchSize: 7 } }));
    await call(handler, run("scheduled-reports", "run:cccccccc", { body: { batchSize: 1000 } }));
    await call(handler, run("scheduled-reports", "run:dddddddd"));
    expect(store.calls.fenced).toEqual([500, 7, 100, 100]);
  });

  it.each([
    ["no claim token", { httpStatus: 200, durationMs: 5 }],
    ["neither status nor error", { claimToken: TOKEN, durationMs: 5 }],
    [
      "both status and error",
      { claimToken: TOKEN, httpStatus: 500, errorCode: "timeout", durationMs: 5 },
    ],
    [
      "an unknown error code",
      { claimToken: TOKEN, errorCode: "connection reset by peer", durationMs: 5 },
    ],
    ["a status of 600", { claimToken: TOKEN, httpStatus: 600, durationMs: 5 }],
    ["a negative duration", { claimToken: TOKEN, httpStatus: 200, durationMs: -1 }],
    ["the response body", { claimToken: TOKEN, httpStatus: 500, durationMs: 5, body: "secret" }],
  ])("refuses a delivery result with %s (400)", async (_name, body) => {
    const { handler, store } = setup();
    expect(
      await call(handler, { routeKey: RESULT, path: { deliveryId: DELIVERY }, body }),
    ).toMatchObject({ status: 400 });
    expect(store.calls.results).toEqual([]);
  });

  it("refuses a delivery result for a delivery id that is not a uuid (400)", async () => {
    const { handler } = setup();
    expect(
      await call(handler, {
        routeKey: RESULT,
        path: { deliveryId: "../../v1/me" },
        body: { claimToken: TOKEN, httpStatus: 200, durationMs: 1 },
      }),
    ).toMatchObject({ status: 400 });
  });

  it("refuses workflow errors with free text (400) and records codes (202)", async () => {
    const recorded: string[] = [];
    const { handler } = setup({
      store: {
        recordWorkflowError: async (w, c) => {
          recorded.push(`${w}:${c}`);
          return true;
        },
      },
    });
    for (const body of [
      { workflow: "Reminders Job", errorCode: "x" },
      { workflow: "reminders", errorCode: "Error: connect ECONNREFUSED 10.0.0.1" },
      { workflow: "reminders", errorCode: "timeout", message: "stack trace" },
    ]) {
      expect(await call(handler, { routeKey: ERRORS, body })).toMatchObject({ status: 400 });
    }
    expect(
      await call(handler, {
        routeKey: ERRORS,
        body: { workflow: "reminders", errorCode: "timeout" },
      }),
    ).toMatchObject({ status: 202, body: { recorded: true } });
    expect(recorded).toEqual(["reminders:timeout"]);
  });
});

describe("Automation API service: idempotency and fencing", () => {
  it("runs a job and answers counts only", async () => {
    const { handler, store } = setup();
    expect(await call(handler, run("overdue-training"))).toEqual({
      status: 200,
      headers: expect.objectContaining({ "cache-control": "no-store", "x-request-id": "req-1" }),
      body: {
        job: "overdue-training",
        runId: RUN_ID,
        state: "started",
        counts: { checked: 3, created: 2 },
        more: false,
      },
    });
    expect(store.calls.begin).toEqual(["overdue-training:run:2026-12-19T06:00"]);
  });

  it("returns the stored answer for a repeated key and never runs the job again (replay)", async () => {
    const { handler, store } = setup({
      store: {
        beginJob: async () => ({
          state: "done",
          runId: RUN_ID,
          execution: 2,
          result: { counts: { checked: 9 }, more: true },
        }),
      },
    });
    expect(await call(handler, run("certificate-reminders"))).toMatchObject({
      status: 200,
      body: { state: "done", runId: RUN_ID, counts: { checked: 9 }, more: true },
    });
    expect(store.calls.fenced).toEqual([]);
  });

  it("answers 409 busy while the same key runs, and 409 for a key reused for another job", async () => {
    const busy = setup({
      store: { beginJob: async () => ({ state: "busy", runId: RUN_ID, execution: 1 }) },
    });
    expect(await call(busy.handler, run("certificate-reminders"))).toMatchObject({
      status: 409,
      headers: { "retry-after": "5" },
      body: { error: { code: "busy" } },
    });
    expect(busy.store.calls.fenced).toEqual([]);

    const reused = setup({
      store: {
        beginJob: async () => {
          throw Object.assign(new Error("idempotency_key_reused"), { code: "22023" });
        },
      },
    });
    expect(await call(reused.handler, run("retention-cleanup"))).toMatchObject({
      status: 409,
      body: { error: { code: "idempotency_key_reused" } },
    });
  });

  it("answers 409 superseded when job_finish was fenced out (the store rolled back)", async () => {
    const { handler, store } = setup({
      store: { runFencedJob: async () => ({ finished: false }) },
    });
    expect(await call(handler, run("certificate-expiry-flags"))).toMatchObject({
      status: 409,
      body: { error: { code: "superseded" } },
    });
    expect(store.calls.failed).toEqual([]);
  });

  it("records a failed job and answers 503 without database text", async () => {
    const { handler, store } = setup({
      store: {
        runFencedJob: async () => {
          throw Object.assign(new Error('relation "secret_table" does not exist'), {
            code: "55P03",
            severity: "ERROR",
          });
        },
      },
    });
    const answer = await call(handler, run("certificate-reminders"));
    expect(answer).toMatchObject({ status: 503, body: { error: { code: "unavailable" } } });
    expect(JSON.stringify(answer)).not.toContain("secret_table");
    expect(store.calls.failed).toEqual(["lock_timeout"]);
  });

  it("does not mark the run failed when the commit was not confirmed", async () => {
    const { handler, store } = setup({
      store: {
        runFencedJob: async () => {
          throw new AutomationCommitUnknownError({ cause: new Error("socket closed") });
        },
      },
    });
    expect(await call(handler, run("certificate-reminders"))).toMatchObject({ status: 503 });
    expect(store.calls.failed).toEqual([]);
  });

  it("computes 'more' from the column that fills up with the batch", () => {
    expect(toJobBatch("certificate-reminders", 2, { checked: 2, created: 0 }).more).toBe(true);
    expect(toJobBatch("certificate-reminders", 3, { checked: 2, created: 0 }).more).toBe(false);
    expect(toJobBatch("certificate-expiry-flags", 5, { flagged: 5, expired: 0 }).more).toBe(true);
    expect(toJobBatch("retention-cleanup", 5, { deleted_events: 1, deleted_job_runs: 5 })).toEqual({
      counts: { deletedEvents: 1, deletedJobRuns: 5 },
      more: true,
    });
    expect(() => toJobBatch("overdue-training", 5, { created: 1 })).toThrow();
    expect(() => toJobBatch("overdue-training", 5, { checked: -1 })).toThrow();
    expect(() => toJobBatch("overdue-training", 5, { checked: "1" })).toThrow();
    expect(() => toJobBatch("overdue-training", 5, undefined)).toThrow();
  });

  it("maps every job to one fixed database function", () => {
    expect(Object.values(AUTOMATION_JOBS)).toEqual([
      "app.create_due_reminders",
      "app.flag_certificate_expiry",
      "app.automation_create_overdue_notices",
      "app.automation_queue_scheduled_reports",
      "app.automation_notify_scheduled_reports",
      "app.automation_emit_time_events",
      "app.automation_queue_notification_emails",
      "app.automation_retention_cleanup",
    ]);
  });
});

describe("Automation API service: rate limits", () => {
  it("counts each route separately for the automation client and answers 429 over the limit", async () => {
    const edge = new FakeEdgeStore();
    const { handler } = setup({ edge, limits: { [RUN]: 2, [HEALTH]: 1 } });
    expect(await call(handler, run("certificate-reminders", "run:11111111"))).toMatchObject({
      status: 200,
    });
    expect(await call(handler, run("certificate-reminders", "run:22222222"))).toMatchObject({
      status: 200,
    });
    const limited = await call(handler, run("certificate-reminders", "run:33333333"));
    expect(limited).toMatchObject({ status: 429, body: { error: { code: "rate_limited" } } });
    expect(Number(limited.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    // Another route has its own counter.
    expect(await call(handler, { routeKey: HEALTH })).toMatchObject({ status: 200 });
    expect(await call(handler, { routeKey: HEALTH })).toMatchObject({ status: 429 });
    // A new minute is a new window.
    clockMs += 60_000;
    expect(await call(handler, run("certificate-reminders", "run:44444444"))).toMatchObject({
      status: 200,
    });
  });

  it("refuses before validation or the database, so floods never reach PostgreSQL", async () => {
    const { handler, store } = setup({ limits: { [RUN]: 1 } });
    await call(handler, run("certificate-reminders", "run:11111111"));
    expect(await call(handler, run("certificate-reminders", "bad key"))).toMatchObject({
      status: 429,
    });
    expect(store.calls.begin).toHaveLength(1);
  });

  it("uses the Stage 13 key format with a uuid subject derived from the client id", () => {
    const subject = automationRateSubject(AUTOMATION_CLIENT);
    expect(subject).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(automationRateSubject(AUTOMATION_CLIENT)).toBe(subject);
    expect(automationRateSubject(INTEGRATION_CLIENT)).not.toBe(subject);
    for (const route of Object.values(AUTOMATION_ROUTES)) {
      expect(rateKey(subject, route.bucket, 1)).toMatch(/^RL#/);
    }
    expect(new Set(Object.values(AUTOMATION_ROUTES).map((r) => r.bucket)).size).toBe(5);
    expect(DEFAULT_AUTOMATION_RATE_LIMITS[RUN]).toBe(60);
    expect(DEFAULT_AUTOMATION_RATE_LIMITS[CLAIM]).toBe(120);
  });

  it("edge outage: writes are refused with 503, the health read is allowed", async () => {
    const edge = new FakeEdgeStore();
    edge.fail.hitRateLimit = "timeout";
    const { handler, store } = setup({ edge });
    expect(await call(handler, run("certificate-reminders"))).toMatchObject({
      status: 503,
      headers: { "retry-after": "30" },
      body: { error: { code: "unavailable" } },
    });
    expect(await call(handler, { routeKey: CLAIM, body: {} })).toMatchObject({ status: 503 });
    expect(
      await call(handler, { routeKey: ERRORS, body: { workflow: "a", errorCode: "b" } }),
    ).toMatchObject({
      status: 503,
    });
    expect(store.calls.begin).toEqual([]);
    expect(await call(handler, { routeKey: HEALTH })).toMatchObject({ status: 200 });
  });
});

describe("Automation API service: webhook deliveries", () => {
  const claimed: ClaimedDelivery = {
    deliveryId: DELIVERY,
    claimToken: TOKEN,
    attempt: 2,
    organizationId: ORG,
    endpointId: ENDPOINT,
    url: "https://hooks.example.com/ct",
    eventId: "0b6d3f0e-7777-4aaa-8bbb-000000000007",
    eventType: "certificate.issued",
    occurredAt: new Date("2026-12-19T06:00:00.000Z"),
    data: { certificateId: "0b6d3f0e-8888-4aaa-8bbb-000000000008" },
  };

  it("returns ready-signed requests that verify with the endpoint secret", async () => {
    const kms = new FakeKms(KMS_KEY);
    const secret = generateSigningSecret();
    const sealed = await sealOutgoingSigningSecret(
      kms,
      { organizationId: ORG, endpointId: ENDPOINT, secretId: SECRET },
      secret,
    );
    const asked: string[] = [];
    const { handler } = setup({
      kms,
      store: {
        claimDeliveries: async (limit) => {
          asked.push(`limit:${limit}`);
          return [claimed];
        },
        deliverySecrets: async (id, token) => {
          asked.push(`${id}:${token}`);
          return [{ secretId: SECRET, version: 1, ...sealed }];
        },
      },
    });
    const answer = await call(handler, { routeKey: CLAIM, body: { limit: 3 } });
    expect(answer.status).toBe(200);
    expect(asked).toEqual(["limit:3", `${DELIVERY}:${TOKEN}`]);
    const [d] = answer.body.deliveries;
    expect(d).toMatchObject({
      deliveryId: DELIVERY,
      claimToken: TOKEN,
      attempt: 2,
      url: "https://hooks.example.com/ct",
      method: "POST",
      timeoutMs: 10_000,
    });
    expect(JSON.parse(d.body)).toEqual({
      id: `evt_${claimed.eventId}`,
      type: "certificate.issued",
      occurredAt: "2026-12-19T06:00:00.000Z",
      organizationId: ORG,
      data: claimed.data,
    });
    expect(d.headers).toMatchObject({
      "content-type": "application/json",
      "user-agent": "CredentialTrack-Webhooks/1",
      "x-ct-event": "certificate.issued",
      "x-ct-delivery-id": DELIVERY,
      "x-ct-timestamp": String(NOW),
    });
    const headers = new Map(Object.entries(d.headers as Record<string, string>));
    const signed = readSignedHeaders({ get: (n) => headers.get(n) ?? null }, NOW);
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    const body = Buffer.from(d.body, "utf8");
    expect(matchSignature([{ key: "s", secret: Buffer.from(secret) }], signed.value, body)).toBe(
      "s",
    );
    expect(
      matchSignature(
        [{ key: "x", secret: Buffer.from(generateSigningSecret()) }],
        signed.value,
        body,
      ),
    ).toBeNull();
    // The secret itself never leaves the service.
    expect(JSON.stringify(answer)).not.toContain(secret);
  });

  it("never opens an inbound secret, or another endpoint's secret, for a delivery", async () => {
    const kms = new FakeKms(KMS_KEY);
    const secret = generateSigningSecret();
    const inbound = await sealSigningSecret(
      kms,
      { organizationId: ORG, integrationId: ENDPOINT, secretId: SECRET },
      secret,
    );
    const otherEndpoint = await sealOutgoingSigningSecret(
      kms,
      { organizationId: ORG, endpointId: DELIVERY, secretId: SECRET },
      secret,
    );
    for (const sealed of [inbound, otherEndpoint]) {
      const { handler } = setup({
        kms,
        store: {
          claimDeliveries: async () => [claimed],
          deliverySecrets: async () => [{ secretId: SECRET, version: 1, ...sealed }],
        },
      });
      expect(await call(handler, { routeKey: CLAIM, body: {} })).toMatchObject({
        status: 200,
        body: { deliveries: [] },
      });
    }
  });

  it("does not hand out a delivery without a secret or with a non-https URL", async () => {
    for (const d of [claimed, { ...claimed, url: "http://hooks.example.com/ct" }]) {
      const { handler } = setup({
        store: { claimDeliveries: async () => [d], deliverySecrets: async () => [] },
      });
      expect(await call(handler, { routeKey: CLAIM, body: {} })).toMatchObject({
        body: { deliveries: [] },
      });
    }
  });

  it("answers 503 for claims when no KMS is configured, without claiming anything", async () => {
    const claim = vi.fn(async () => [claimed]);
    const { handler } = setup({ kms: null, store: { claimDeliveries: claim } });
    expect(await call(handler, { routeKey: CLAIM, body: {} })).toMatchObject({ status: 503 });
    expect(claim).not.toHaveBeenCalled();
  });

  it("records a result and maps a lost claim (replay of an old token) to 409 claim_lost", async () => {
    const ok = setup({
      store: {
        recordDeliveryResult: async () => ({
          status: "retrying",
          nextAttemptAt: new Date("2026-12-19T06:05:00.000Z"),
        }),
      },
    });
    expect(
      await call(ok.handler, {
        routeKey: RESULT,
        path: { deliveryId: DELIVERY },
        body: { claimToken: TOKEN, errorCode: "timeout", durationMs: 10_000 },
      }),
    ).toMatchObject({
      status: 200,
      body: { status: "retrying", nextAttemptAt: "2026-12-19T06:05:00.000Z" },
    });

    const lost = setup({
      store: {
        recordDeliveryResult: async () => {
          throw Object.assign(new Error("claim_lost"), { code: "P0002" });
        },
      },
    });
    expect(
      await call(lost.handler, {
        routeKey: RESULT,
        path: { deliveryId: DELIVERY },
        body: { claimToken: TOKEN, httpStatus: 200, durationMs: 10 },
      }),
    ).toMatchObject({ status: 409, body: { error: { code: "claim_lost" } } });
  });

  it("builds the envelope from ids and codes only", () => {
    expect(Object.keys(JSON.parse(deliveryBody(claimed)))).toEqual([
      "id",
      "type",
      "occurredAt",
      "organizationId",
      "data",
    ]);
  });
});

describe("Automation API service: notification e-mails", () => {
  const email = (n: number) => ({
    emailId: `0b6d3f0e-9999-4aaa-8bbb-${String(n).padStart(12, "0")}`,
    claimToken: TOKEN,
    attempt: 1,
    organizationSlug: "acme",
    recipientEmail: `person${n}@example.com`,
    notificationKind: "certificate_expiry",
    template: "notification_v1",
  });

  it("queues inside the fence, then sends and records each e-mail; n8n sees counts only", async () => {
    const sender = new FakeEmailSender();
    sender.script.push({ outcome: "retryable", errorCode: "throttled" });
    let claims = 0;
    const recorded: unknown[] = [];
    const { handler } = setup({
      email: { sender, appUrl: "https://app.example.com" },
      store: {
        runFencedJob: async () => ({
          finished: true,
          batch: { counts: { checked: 2, queued: 2 }, more: false },
        }),
        claimEmails: async () => (claims++ === 0 ? [email(1), email(2)] : []),
        recordEmailResult: async (input) => {
          recorded.push(input);
          return { status: input.outcome === "sent" ? "sent" : "retrying" };
        },
      },
    });
    const answer = await call(handler, run("notification-emails"));
    expect(answer).toMatchObject({
      status: 200,
      body: {
        state: "started",
        counts: { checked: 2, queued: 2, emailsSent: 1, emailsRetrying: 1 },
        more: false,
      },
    });
    expect(JSON.stringify(answer)).not.toContain("@example.com");
    expect(sender.sent).toEqual([
      {
        to: "person2@example.com",
        subject: "A certificate reminder is waiting in CredentialTrack",
        text: expect.stringContaining("https://app.example.com/org/acme/my-certificates"),
        html: expect.stringContaining('href="https://app.example.com/org/acme/my-certificates"'),
      },
    ]);
    expect(sender.deliveries.map((d) => d.context)).toEqual([
      { deliveryId: email(2).emailId, attempt: 1 },
    ]);
    expect(recorded).toEqual([
      expect.objectContaining({
        outcome: "retryable",
        errorCode: "throttled",
        providerMessageId: null,
      }),
      expect.objectContaining({ outcome: "sent", errorCode: null }),
    ]);
  });

  it("an adapter failure is unknown (never resent); after the time budget nothing more is sent", async () => {
    const sender = new FakeEmailSender();
    sender.send = async () => {
      clockMs += EMAIL_SEND_BUDGET_MS; // a slow provider
      throw new Error("socket hang up");
    };
    const recorded: string[] = [];
    const { handler } = setup({
      email: { sender, appUrl: "https://app.example.com" },
      store: {
        claimEmails: async () => Array.from({ length: 10 }, (_, i) => email(i)),
        recordEmailResult: async (input) => {
          recorded.push(`${input.outcome}:${input.errorCode}`);
          return { status: input.outcome === "unknown" ? "unknown" : "retrying" };
        },
      },
    });
    const answer = await call(handler, run("notification-emails"));
    // The first send failed unclearly; the other nine were never handed over: retried later.
    expect(answer.body).toMatchObject({
      more: true,
      counts: { emailsUnknown: 1, emailsRetrying: 9 },
    });
    expect(recorded).toEqual([
      "unknown:adapter_error",
      ...Array(9).fill("retryable:send_budget_exhausted"),
    ]);
  });

  it("gate settings: off unless exactly true; refused in production; origin required", () => {
    expect(automationEmail({})).toBeNull();
    expect(automationEmail({ AUTOMATION_EMAIL_ALLOWED: "yes" })).toBeNull();
    expect(() =>
      automationEmail({ AUTOMATION_EMAIL_ALLOWED: "true", NODE_ENV: "production" }),
    ).toThrow(/AUTOMATION_EMAIL_ALLOWED/);
    expect(() => automationEmail({ AUTOMATION_EMAIL_ALLOWED: "true" })).toThrow(
      /AUTOMATION_APP_URL/,
    );
    expect(() =>
      automationEmail({
        AUTOMATION_EMAIL_ALLOWED: "true",
        AUTOMATION_APP_URL: "http://evil.example",
      }),
    ).toThrow();
    expect(
      automationEmail({
        AUTOMATION_EMAIL_ALLOWED: "true",
        AUTOMATION_APP_URL: "http://localhost:3000",
      })?.appUrl,
    ).toBe("http://localhost:3000");
  });

  it("KMS settings: the fake only outside production; production needs a key ARN", () => {
    expect(automationKms({})).toBeNull();
    expect(automationKms({ INTEGRATIONS_FAKE_KMS_KEY: KMS_KEY })).toBeInstanceOf(FakeKms);
    expect(() =>
      automationKms({ NODE_ENV: "production", INTEGRATIONS_FAKE_KMS_KEY: KMS_KEY }),
    ).toThrow(/INTEGRATIONS_KMS_KEY_ARN/);
    expect(() =>
      automationKms({
        INTEGRATIONS_KMS_KEY_ARN: "arn:aws:kms:us-east-1:000000000000:key/abc",
        INTEGRATIONS_AWS_REGION: "ap-southeast-2",
      }),
    ).toThrow(/INTEGRATIONS_KMS_KEY_ARN/);
  });
});
