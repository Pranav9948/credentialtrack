import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorizationSnapshot } from "@/server/integrations/api/access";
import { problemFromDatabase, safeErrorInfo } from "@/server/integrations/api/errors";
import { createApiService, type ApiRequest } from "@/server/integrations/api/service";
import {
  API_ROLE,
  ApiRoleError,
  CommitUnknownError,
  createPgApiStore,
  type ApiStore,
  type ApiTransaction,
  type IdempotencyState,
} from "@/server/integrations/api/store";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { captureLogs } from "@/server/log/logger";

/**
 * Stage 13.7: the external API service with a fake store. Order of checks, validation, answers,
 * rate limits, errors and logs. The SQL behaviour is tested in
 * tests/db/integration-api-service.test.ts.
 */
const CLIENT = "client0123456789";
const NOW_MS = 1_797_500_000_000;
const LATER = NOW_MS / 1000 + 600;
const ALL = [
  "events.read",
  "events.replay",
  "members.read",
  "enrollments.read",
  "enrollments.write",
  "certificates.read",
];
const ID = "6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30";
const ID2 = "a83e5f10-7b2c-4d9e-8f61-2c4b9a7d3e15";
const SNAPSHOT: AuthorizationSnapshot = {
  clientStatus: "active",
  integrationId: "11111111-1111-4111-8111-111111111111",
  integrationStatus: "active",
  organizationId: "22222222-2222-4222-8222-222222222222",
  organizationStatus: "active",
  scopes: ALL,
  actingUserId: "33333333-3333-4333-8333-333333333333",
  actingMemberRole: "admin",
  actingMemberStatus: "active",
};
const SNAPSHOT_ROW = {
  client_status: SNAPSHOT.clientStatus,
  integration_id: SNAPSHOT.integrationId,
  integration_status: SNAPSHOT.integrationStatus,
  organization_id: SNAPSHOT.organizationId,
  organization_status: SNAPSHOT.organizationStatus,
  scopes: SNAPSHOT.scopes,
  acting_user_id: SNAPSHOT.actingUserId,
  acting_member_role: SNAPSHOT.actingMemberRole,
  acting_member_status: SNAPSHOT.actingMemberStatus,
};
const dbError = (code: string, message: string) =>
  Object.assign(new Error(message), { code, severity: "ERROR" });

let snapshot: AuthorizationSnapshot | null;
let begin: IdempotencyState;
let calls: string[];
let tx: { [K in keyof ApiTransaction]: ReturnType<typeof vi.fn> };
let store: ApiStore;
let edge: FakeEdgeStore;

beforeEach(() => {
  snapshot = SNAPSHOT;
  begin = { state: "started" };
  calls = [];
  const step =
    <T>(name: string, value: () => T) =>
    async () => {
      calls.push(name);
      return value();
    };
  tx = {
    snapshot: vi.fn(step("access", () => snapshot)),
    me: vi.fn(step("me", () => ({ integrationName: "HR", organizationName: "Org" }))),
    listEvents: vi.fn(step("list", () => [])),
    getEvent: vi.fn(step("event", () => null)),
    replayEvent: vi.fn(step("replay", () => undefined)),
    listMembers: vi.fn(step("list", () => [])),
    listEnrollments: vi.fn(step("list", () => [])),
    enroll: vi.fn(step("enroll", () => ({ enrollmentId: ID, outcome: "created" }))),
    listCertificates: vi.fn(step("list", () => [])),
    getCertificate: vi.fn(step("certificate", () => null)),
    beginKey: vi.fn(step("begin", () => begin)),
    finishKey: vi.fn(step("finish", () => undefined)),
  };
  store = {
    snapshot: async () => snapshot,
    transaction: (_context, run) => run(tx as unknown as ApiTransaction),
  };
  edge = new FakeEdgeStore();
});

type Options = Partial<Omit<ApiRequest, "headers" | "rawBody" | "query">> & {
  headers?: Record<string, string>;
  body?: unknown;
  raw?: Uint8Array | string;
  query?: string;
  limits?: { api_read: number; api_write: number };
};

function call(routeKey: string, o: Options = {}) {
  const raw = o.raw ?? (o.body === undefined ? "" : JSON.stringify(o.body));
  const service = createApiService({ store, edge, limits: o.limits, now: () => NOW_MS });
  return service.handle({
    routeKey,
    pathParameters: o.pathParameters ?? { eventId: ID, certificateId: ID },
    query: new URLSearchParams(o.query ?? ""),
    headers: new Headers({ "content-type": "application/json", ...o.headers }),
    rawBody: typeof raw === "string" ? Buffer.from(raw) : raw,
    caller: o.caller === undefined ? { clientId: CLIENT, scopes: ALL, expiresAt: LATER } : o.caller,
    requestId: "req-1",
  });
}
const REPLAY = "POST /v1/events/{eventId}/replay";
const ENROLL = "POST /v1/enrollments";
const KEY = { "idempotency-key": "key-1" };
const errorOf = (r: { status: number; body: unknown }) => [
  r.status,
  (r.body as { error: { code: string } }).error?.code,
];

describe("access (design 5.4)", () => {
  const cases: [string, Partial<AuthorizationSnapshot> | null, number, string][] = [
    ["unknown client", null, 401, "invalid_token"],
    ["revoked client", { clientStatus: "revoked" }, 401, "invalid_token"],
    ["disabled integration", { integrationStatus: "disabled" }, 403, "integration_disabled"],
    ["suspended organization", { organizationStatus: "suspended" }, 403, "organization_suspended"],
    ["scope removed in PostgreSQL", { scopes: ["members.read"] }, 403, "insufficient_scope"],
    ["demoted member", { actingMemberRole: "assessor" }, 403, "integration_needs_reassignment"],
    ["suspended member", { actingMemberStatus: "x" }, 403, "integration_needs_reassignment"],
    ["no member", { actingMemberRole: null }, 403, "integration_needs_reassignment"],
  ];
  it.each(cases)("%s", async (_name, change, status, code) => {
    snapshot = change && { ...SNAPSHOT, ...change };
    expect(errorOf(await call("GET /v1/events"))).toEqual([status, code]);
    expect(errorOf(await call(REPLAY, { headers: KEY }))).toEqual([status, code]);
    expect(calls).toEqual([]);
  });

  it("the token must have the scope too, and the caller must come from the authorizer", async () => {
    const caller = { clientId: CLIENT, scopes: ["events.read"], expiresAt: LATER };
    expect(errorOf(await call(REPLAY, { caller, headers: KEY }))).toEqual([
      403,
      "insufficient_scope",
    ]);
    expect(errorOf(await call("GET /v1/events", { caller: null }))).toEqual([401, "invalid_token"]);
    expect(errorOf(await call("GET /v1/nothing"))).toEqual([404, "not_found"]);
    expect(calls).toEqual([]);
  });

  it("GET /v1/me needs any one scope and shows only the scopes that work", async () => {
    snapshot = { ...SNAPSHOT, scopes: ["events.read", "members.read"] };
    const r = await call("GET /v1/me", {
      caller: { clientId: CLIENT, scopes: ["members.read", "events.replay"], expiresAt: LATER },
    });
    expect(r.body).toEqual({
      data: { integrationName: "HR", organizationName: "Org", scopes: ["members.read"] },
    });
    const caller = { clientId: CLIENT, scopes: [], expiresAt: LATER };
    expect(errorOf(await call("GET /v1/me", { caller }))).toEqual([403, "insufficient_scope"]);
  });

  it("refuses an expired token itself, before the database, also for a stored answer", async () => {
    const reads = vi.spyOn(store, "snapshot");
    begin = { state: "completed", status: 202, body: {} };
    for (const expiresAt of [NOW_MS / 1000 - 1, NOW_MS / 1000, Number.NaN]) {
      const caller = { clientId: CLIENT, scopes: ALL, expiresAt };
      expect(errorOf(await call("GET /v1/events", { caller }))).toEqual([401, "invalid_token"]);
      expect(errorOf(await call(REPLAY, { caller, headers: KEY }))).toEqual([401, "invalid_token"]);
    }
    expect(reads).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    const caller = { clientId: CLIENT, scopes: ALL, expiresAt: NOW_MS / 1000 + 1 };
    expect((await call("GET /v1/events", { caller })).status).toBe(200);
  });
});

describe("idempotent writes", () => {
  it("checks the access after the key and again after the change, then stores the answer", async () => {
    const r = await call(REPLAY, { headers: KEY });
    expect(r).toMatchObject({ status: 202, body: { data: { eventId: ID, status: "pending" } } });
    expect(r.headers["idempotency-replayed"]).toBeUndefined();
    expect(calls).toEqual(["begin", "access", "replay", "access", "finish"]);
    expect(tx.finishKey).toHaveBeenCalledWith("key-1", 202, r.body);
  });

  it("returns the stored answer without doing anything again", async () => {
    begin = { state: "completed", status: 202, body: { data: { eventId: ID, status: "pending" } } };
    const r = await call(REPLAY, { headers: KEY });
    expect(r).toMatchObject({ status: 202, body: begin.body });
    expect(r.headers["idempotency-replayed"]).toBe("true");
    expect(calls).toEqual(["begin", "access"]);
  });

  it("gives no stored answer, and not even a key conflict, once the access is gone", async () => {
    store.snapshot = async () => SNAPSHOT; // the first check still passed
    snapshot = { ...SNAPSHOT, scopes: ["events.read"] };
    for (const state of [{ state: "completed", status: 202, body: {} }, { state: "mismatch" }]) {
      begin = state as IdempotencyState;
      expect(errorOf(await call(REPLAY, { headers: KEY }))).toEqual([403, "insufficient_scope"]);
    }
    expect(calls).not.toContain("replay");
  });

  it("refuses when the organization was suspended while waiting for the event", async () => {
    tx.replayEvent.mockImplementation(async () => {
      snapshot = { ...SNAPSHOT, organizationStatus: "suspended" };
    });
    expect(errorOf(await call(REPLAY, { headers: KEY }))).toEqual([403, "organization_suspended"]);
    expect(tx.finishKey).not.toHaveBeenCalled();
  });

  it("422 for a reused key, 409 while the same key is running", async () => {
    begin = { state: "mismatch" };
    expect(errorOf(await call(REPLAY, { headers: KEY }))).toEqual([422, "idempotency_key_reused"]);
    begin = { state: "in_progress" };
    const r = await call(REPLAY, { headers: KEY });
    expect(errorOf(r)).toEqual([409, "request_in_progress"]);
    expect(r.headers["retry-after"]).toBe("1");
  });

  it("the key stands for method, real path and content; spelling does not matter", async () => {
    const seen = async (routeKey: string, o: Options) => {
      tx.beginKey.mockClear();
      await call(routeKey, { headers: KEY, ...o });
      return tx.beginKey.mock.calls[0].slice(1);
    };
    const a = await seen(ENROLL, { body: { cohortId: ID, learnerId: ID2 } });
    expect(await seen(ENROLL, { raw: `{ "learnerId":"${ID2}","cohortId":"${ID.toUpperCase()}"}` }))
      .toEqual(a); // prettier-ignore
    expect(await seen(ENROLL, { body: { cohortId: ID2, learnerId: ID } })).not.toEqual(a);
    const b = await seen(REPLAY, {});
    expect(b[0]).toBe(`POST /v1/events/${ID}/replay`);
    expect(await seen(REPLAY, { body: {} })).toEqual(b);
    expect(await seen(REPLAY, { body: { expectedReplayCount: 0 } })).not.toEqual(b);
    expect(await seen(REPLAY, { pathParameters: { eventId: ID2 } })).not.toEqual(b);
  });

  it.each([undefined, "", "has space", "x".repeat(101), "a,b", "é"])(
    "a missing or invalid key (%s) is refused before the database",
    async (key) => {
      const headers: Record<string, string> = key === undefined ? {} : { "idempotency-key": key };
      const r = await call(REPLAY, { headers });
      expect(errorOf(r)).toEqual([400, "invalid_request"]);
      expect(r.body).toMatchObject({ error: { fields: ["Idempotency-Key"], requestId: "req-1" } });
      expect(calls).toEqual([]);
    },
  );

  it("expectedReplayCount: refused when the event was replayed in between; needs events.read", async () => {
    tx.getEvent.mockResolvedValue({ replayCount: 2 });
    const body = { expectedReplayCount: 1 };
    expect((await call(REPLAY, { headers: KEY, body })).status).toBe(202);
    tx.getEvent.mockResolvedValue({ replayCount: 3 });
    expect(errorOf(await call(REPLAY, { headers: KEY, body }))).toEqual([409, "event_changed"]);
    expect(tx.finishKey).toHaveBeenCalledTimes(1);
    const caller = { clientId: CLIENT, scopes: ["events.replay"], expiresAt: LATER };
    expect(errorOf(await call(REPLAY, { headers: KEY, body, caller }))).toEqual([
      403,
      "insufficient_scope",
    ]);
  });

  it("enrollment: 201 when created, 200 when already enrolled", async () => {
    const body = { cohortId: ID, learnerId: ID2 };
    expect(await call(ENROLL, { headers: KEY, body })).toMatchObject({
      status: 201,
      body: { data: { enrollmentId: ID, outcome: "created" } },
    });
    tx.enroll.mockResolvedValue({ enrollmentId: ID, outcome: "already_enrolled" });
    expect((await call(ENROLL, { headers: KEY, body })).status).toBe(200);
  });

  it("an unconfirmed commit gives 503 and tells the client to repeat with the same key", async () => {
    store.transaction = async () => {
      throw new CommitUnknownError({ cause: new Error("socket closed") });
    };
    const r = await call(REPLAY, { headers: KEY });
    expect(errorOf(r)).toEqual([503, "temporarily_unavailable"]);
    expect(JSON.stringify(r.body)).toContain("same Idempotency-Key");
    expect(r.headers["retry-after"]).toBe("5");
  });
});

describe("validation", () => {
  it.each([
    ["GET /v1/events", "status=unknown", "status"],
    ["GET /v1/events", "type=other", "type"],
    ["GET /v1/events", "limit=0", "limit"],
    ["GET /v1/events", "limit=101", "limit"],
    ["GET /v1/events", "limit=5&limit=6", "limit"],
    ["GET /v1/events", "cursor=abc", "cursor"],
    ["GET /v1/events", "organizationId=x", "_"],
    ["GET /v1/members", "role=superadmin", "role"],
    ["GET /v1/enrollments", "cohortId=1", "cohortId"],
    ["GET /v1/certificates", "issuedSince=yesterday", "issuedSince"],
    ["GET /v1/certificates", "issuedSince=0001-01-01T00:00:00Z", "issuedSince"],
    ["GET /v1/certificates", "updatedSince=2026-01-01T00:00:00Z", "_"],
    ["GET /v1/me", "x=1", "_"],
  ])("%s?%s", async (route, query, field) => {
    const r = await call(route, { query });
    expect(errorOf(r)).toEqual([400, "invalid_request"]);
    expect(r.body).toMatchObject({ error: { fields: [field] } });
    expect(calls).toEqual([]);
  });

  it("body problems: type, size, JSON, unknown and wrong fields", async () => {
    const send = async (o: Options) => errorOf(await call(ENROLL, { ...o, headers: { ...KEY, ...o.headers } })); // prettier-ignore
    const body = { cohortId: ID, learnerId: ID2 };
    expect(await send({ body, headers: { "content-type": "text/plain" } })).toEqual([
      415,
      "unsupported_media_type",
    ]);
    expect(await send({ raw: "x".repeat(64 * 1024 + 1) })).toEqual([413, "payload_too_large"]);
    expect(await send({ raw: "{" })).toEqual([400, "invalid_request"]);
    expect(await send({ raw: "" })).toEqual([400, "invalid_request"]);
    expect(await send({ raw: new Uint8Array([0x22, 0xff, 0x22]) })).toEqual([
      400,
      "invalid_request",
    ]);
    for (const bad of [[], null, {}, { ...body, email: "a@b.example" }, { ...body, cohortId: 1 }]) {
      expect(await send({ body: bad })).toEqual([422, "invalid_body"]);
    }
    expect(calls).toEqual([]);
  });

  it("a malformed id in the path is answered like an unknown id", async () => {
    for (const route of [
      "GET /v1/events/{eventId}",
      REPLAY,
      "GET /v1/certificates/{certificateId}",
    ]) {
      const pathParameters = { eventId: "1 OR 1=1", certificateId: "../x" };
      expect(errorOf(await call(route, { pathParameters, headers: KEY }))).toEqual([
        404,
        "not_found",
      ]);
    }
  });

  it("lists: default limit, filters and the next cursor", async () => {
    await call("GET /v1/events");
    expect(tx.listEvents).toHaveBeenCalledWith({
      status: null,
      type: null,
      after: null,
      limit: 50,
    });
    tx.listCertificates.mockResolvedValue([{ certificateId: ID }, { certificateId: ID2 }]);
    const query = `status=valid&issuedSince=2026-01-01T10:00:00%2B10:00&limit=2&cursor=${ID}`;
    const r = await call("GET /v1/certificates", { query });
    expect(tx.listCertificates).toHaveBeenCalledWith({
      status: "valid",
      issuedSince: "2026-01-01T00:00:00.000Z",
      after: ID,
      limit: 2,
    });
    expect(r.body).toMatchObject({ meta: { nextCursor: ID2 } });
    const last = await call("GET /v1/certificates", { query: "limit=3" });
    expect(last.body).toMatchObject({ meta: { nextCursor: null } });
  });
});

describe("rate limits and outages (design 9.3, 11.3)", () => {
  it("counts reads and writes apart and says when to retry", async () => {
    const limits = { api_read: 1, api_write: 1 };
    expect((await call("GET /v1/events", { limits })).status).toBe(200);
    const r = await call("GET /v1/events", { limits });
    expect(errorOf(r)).toEqual([429, "rate_limited"]);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect((await call(REPLAY, { limits, headers: KEY })).status).toBe(202);
    expect((await call(REPLAY, { limits, headers: KEY })).status).toBe(429);
  });

  it("without the edge store writes are refused with 503 and reads still work", async () => {
    edge.fail = { hitRateLimit: "unavailable" };
    expect(errorOf(await call(REPLAY, { headers: KEY }))).toEqual([503, "temporarily_unavailable"]);
    expect(calls).toEqual([]);
    expect((await call("GET /v1/events")).status).toBe(200);
  });

  it("database down: 503 with Retry-After", async () => {
    store.snapshot = async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    };
    const r = await call("GET /v1/events");
    expect(errorOf(r)).toEqual([503, "temporarily_unavailable"]);
    expect(r.headers["retry-after"]).toBe("5");
  });
});

describe("database errors", () => {
  it.each([
    ["42501", "scope_not_allowed", "insufficient_scope"],
    ["42501", "integration_inactive", "integration_disabled"],
    ["42501", "organization_inactive", "organization_suspended"],
    ["42501", "api_client_inactive", "invalid_token"],
    ["42501", "acting_member_invalid", "integration_needs_reassignment"],
    ["42501", "integration_context_mismatch", "temporarily_unavailable"],
    ["42501", "permission denied for function x", "internal_error"],
    ["P0002", "event_not_found", "not_found"],
    ["P0002", "cohort_not_found", "cohort_not_found"],
    ["23514", "event_not_replayable", "event_not_replayable"],
    ["23514", "event_payload_purged", "event_payload_purged"],
    ["23514", "This cohort is not open for new enrollments", "internal_error"],
    ["22023", "invalid_cursor", "invalid_request"],
    ["55P03", "canceling statement due to lock timeout", "temporarily_unavailable"],
    ["40P01", "deadlock detected", "temporarily_unavailable"],
    ["42501", "toString", "internal_error"],
    ["XX000", "replay_mismatch", "internal_error"],
  ])("%s %s -> %s", (code, message, expected) => {
    expect(problemFromDatabase(dbError(code, message)).code).toBe(expected);
  });

  it("the enrollment guard's refusal is a 409 without its text", async () => {
    const text = "This cohort is not open for new enrollments";
    tx.enroll.mockRejectedValue(dbError("23514", text));
    const r = await call(ENROLL, { headers: KEY, body: { cohortId: ID, learnerId: ID2 } });
    expect(errorOf(r)).toEqual([409, "enrollment_not_allowed"]);
    expect(JSON.stringify(r.body)).not.toContain(text);
  });
});

describe("logs (design test 23)", () => {
  it("hold ids, codes and a key hash; never the key, body, token or database text", async () => {
    tx.enroll.mockRejectedValue(dbError("XX000", "secret detail jane@example.com"));
    const { text, lines } = await captureLogs(async () => {
      await call(ENROLL, {
        headers: { "idempotency-key": "hr-req-20491", authorization: "Bearer eyJhbGciOi.x.y" },
        body: { cohortId: ID, learnerId: ID2 },
      });
      await call(REPLAY, { headers: { "idempotency-key": "hr-req-20491" } });
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ status: 500, dbCode: "XX000", requestId: "req-1" });
    expect(lines[1]).toMatchObject({ status: 202, eventId: ID, keyHash: expect.any(String) });
    for (const leak of ["hr-req-20491", "eyJ", "jane", "secret detail", ID2]) {
      expect(text).not.toContain(leak);
    }
  });

  it("an unexpected error is logged with its kind, class and code, never with its text", async () => {
    const secret = "Bearer eyJhbGciOi.x.y key=hr-req-20491 body={jane@example.com} whsec_abc";
    const fail = async (error: unknown) => {
      tx.enroll.mockRejectedValue(error);
      const body = { cohortId: ID, learnerId: ID2 };
      const { lines, text } = await captureLogs(() => call(ENROLL, { headers: KEY, body }));
      for (const leak of ["eyJ", "hr-req", "jane", "whsec_", "at Object", "stack"]) {
        expect(text).not.toContain(leak);
      }
      return lines[0];
    };
    expect(await fail(new TypeError(secret))).toMatchObject({
      status: 500,
      errorCategory: "internal",
      errorType: "TypeError",
    });
    const detailed = Object.assign(dbError("57014", secret), { detail: secret, where: secret });
    expect(await fail(detailed)).toMatchObject({
      status: 503,
      errorCategory: "statement_timeout",
      dbCode: "57014",
    });
    const socket = Object.assign(new Error(secret), { code: "ECONNRESET", address: secret });
    expect(await fail(socket)).toMatchObject({
      status: 503,
      errorCategory: "db_unavailable",
      errorCode: "ECONNRESET",
    });
  });

  it("nothing the error says about itself is trusted", () => {
    const strange = Object.assign(new Error("x"), { name: "jane@example.com", code: "whsec_abc" });
    expect(safeErrorInfo(strange)).toEqual({ errorCategory: "internal", errorType: "other" });
    for (const thrown of [null, undefined, "whsec_abc", { name: "TypeError" }]) {
      expect(safeErrorInfo(thrown)).toEqual({ errorCategory: "internal", errorType: "other" });
    }
  });

  it("an unconfirmed commit is logged with the reason behind it", async () => {
    store.transaction = async () => {
      throw new CommitUnknownError({ cause: new Error("Connection terminated unexpectedly") });
    };
    const { lines } = await captureLogs(() => call(REPLAY, { headers: KEY }));
    expect(lines[0]).toMatchObject({ commitUnknown: true, errorCategory: "db_unavailable" });
  });
});

describe("PostgreSQL store", () => {
  const CONTEXT = { clientId: CLIENT, integrationId: ID, organizationId: ID, actingUserId: ID2 };
  function pool(answer: (sql: string) => unknown) {
    const sql: string[] = [];
    const released: unknown[] = [];
    // A real EventEmitter: like a pg client, it THROWS on an "error" event without a listener.
    const client = Object.assign(new EventEmitter(), {
      async query(text: string) {
        sql.push(text.split(" ").slice(0, 2).join(" "));
        return { rows: ((await answer(text)) ?? []) as never[] };
      },
      release: (broken?: boolean | Error) => void released.push(broken),
    });
    const store = createPgApiStore({ connect: async () => client });
    return { sql, released, client, store };
  }
  const role = (name: string) => (text: string) =>
    text.includes("current_user") ? [{ role: name }] : undefined;

  it("refuses any other database role before a transaction starts", async () => {
    const p = pool(role("credentialtrack_app"));
    await expect(p.store.transaction(CONTEXT, async () => 1)).rejects.toBeInstanceOf(ApiRoleError);
    await expect(p.store.snapshot(CLIENT)).rejects.toBeInstanceOf(ApiRoleError);
    expect(p.sql).toEqual(["SELECT current_user", "SELECT current_user"]);
    expect(p.released.every((r) => r instanceof Error)).toBe(true);
  });

  it("commits on success and rolls back on any error", async () => {
    const p = pool(role(API_ROLE));
    expect(await p.store.transaction(CONTEXT, async () => 7)).toBe(7);
    await expect(
      p.store.transaction(CONTEXT, async () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(p.sql.filter((s) => /^(BEGIN|COMMIT|ROLLBACK)/.test(s))).toEqual([
      "BEGIN ISOLATION",
      "COMMIT",
      "BEGIN ISOLATION",
      "ROLLBACK",
    ]);
    expect(p.released).toEqual([undefined, undefined]);
  });

  it("an unconfirmed commit is reported as unknown and the connection is thrown away", async () => {
    const p = pool((text) => {
      if (text === "COMMIT") throw new Error("Connection terminated");
      return role(API_ROLE)(text);
    });
    await expect(p.store.transaction(CONTEXT, async () => 1)).rejects.toBeInstanceOf(
      CommitUnknownError,
    );
    expect(p.released[0]).toBeInstanceOf(Error);
  });

  const LOST = () => new Error("Connection terminated unexpectedly");

  it("a connection that breaks inside the transaction gives 503, not an uncaught error", async () => {
    const p = pool((text) => {
      if (text.includes("api_authorization_snapshot")) return [SNAPSHOT_ROW];
      if (text.includes("api_idempotency_begin")) return [{ state: "started" }];
      if (text.includes("api_replay_event")) {
        // What pg does: the event comes first, then the running query is rejected.
        p.client.emit("error", LOST());
        throw LOST();
      }
      return role(API_ROLE)(text);
    });
    store = p.store;
    const r = await call(REPLAY, { headers: KEY });
    expect(errorOf(r)).toEqual([503, "temporarily_unavailable"]);
    expect(r.headers["retry-after"]).toBe("5");
    expect(JSON.stringify(r.body)).not.toContain("terminated");
    // No ROLLBACK or COMMIT on the dead connection; it is closed, so PostgreSQL rolls back.
    expect(p.sql.slice(-1)).toEqual(["SELECT app.api_replay_event($1::uuid)"]);
    expect(p.released).toEqual([undefined, expect.any(Error)]);
    expect(p.client.listenerCount("error")).toBe(0);
  });

  it("a connection that breaks BETWEEN two queries is not used again", async () => {
    const p = pool(role(API_ROLE));
    const run = async () => {
      p.client.emit("error", LOST());
      throw new Error("refused");
    };
    await expect(p.store.transaction(CONTEXT, run)).rejects.toThrow("refused");
    expect(p.sql).not.toContain("ROLLBACK");
    expect(p.released[0]).toBeInstanceOf(Error);
  });

  it.each<[string, Error, boolean]>([
    ["an ordinary database error", dbError("23514", "x"), true],
    [
      "FATAL: closed by an administrator",
      Object.assign(dbError("57P01", "x"), { severity: "FATAL" }),
      false,
    ],
    ["a driver error", new Error("Query read timeout"), false],
  ])("after %s the connection is reused only if it still works", async (_name, error, usable) => {
    const p = pool(role(API_ROLE));
    const run = (tx: ApiTransaction) => tx.me();
    const query = p.client.query;
    p.client.query = async (text) => {
      if (text.includes("api_me")) throw error;
      return query(text);
    };
    await expect(p.store.transaction(CONTEXT, run)).rejects.toBe(error);
    expect(p.sql.includes("ROLLBACK")).toBe(usable);
    expect(p.released[0] === undefined).toBe(usable);
  });

  it("the first access check has its own time limit and always ends its transaction", async () => {
    let answer: () => unknown = () => [SNAPSHOT_ROW];
    const texts: string[] = [];
    const p = pool((text) => {
      texts.push(text);
      return text.includes("api_authorization_snapshot") ? answer() : role(API_ROLE)(text);
    });
    expect(await p.store.snapshot(CLIENT)).toEqual(SNAPSHOT);
    expect(texts[1]).toBe("BEGIN; SET LOCAL statement_timeout = '3s'");
    expect(texts.at(-1)).toBe("COMMIT");

    answer = () => {
      throw dbError("57014", "canceling statement due to statement timeout");
    };
    store = p.store;
    const r = await call("GET /v1/events");
    expect(errorOf(r)).toEqual([503, "temporarily_unavailable"]);
    expect(JSON.stringify(r.body)).not.toContain("statement");
    expect(texts.at(-1)).toBe("ROLLBACK");
    expect(p.released).toEqual([undefined, undefined]);
  });

  it("no free connection in time: 503", async () => {
    store = createPgApiStore({
      connect: async () => {
        throw new Error("timeout exceeded when trying to connect"); // the text of pg-pool
      },
    });
    expect(errorOf(await call("GET /v1/events"))).toEqual([503, "temporarily_unavailable"]);
  });

  it("writes every time as UTC with milliseconds", async () => {
    const at = new Date("2026-12-17T09:30:00Z");
    const event = { attempts: "1", replay_count: 0, received_at: at, completed_at: at };
    const rows: Record<string, unknown[]> = {
      api_list_events: [event, { ...event, completed_at: null }],
      api_get_event: [
        {
          ...event,
          result_ref: null,
          attempt_history: [
            // How PostgreSQL writes times inside JSON.
            {
              attemptNo: 1,
              replayNo: 0,
              startedAt: "2026-12-17T19:30:00.123456+10:00",
              finishedAt: "2026-12-17T09:30:00+00:00",
              outcome: "succeeded",
              errorCode: null,
            },
            {
              attemptNo: 2,
              replayNo: 0,
              startedAt: "2026-12-17T09:30:00+00:00",
              finishedAt: null,
              outcome: null,
              errorCode: null,
            },
          ],
        },
      ],
      api_list_enrollments: [{ enrolled_at: at, completed_at: at, withdrawn_at: null }],
      api_list_certificates: [{ issued_at: at, expires_at: at }],
      api_get_certificate: [{ issued_at: at, expires_at: null }],
    };
    const p = pool((text) => {
      const name = Object.keys(rows).find((n) => text.includes(`app.${n}(`));
      return name ? rows[name] : role(API_ROLE)(text);
    });
    const page = { after: null, limit: 5 };
    const found = await p.store.transaction(CONTEXT, async (tx) => [
      await tx.listEvents({ status: null, type: null, ...page }),
      await tx.getEvent(ID),
      await tx.listEnrollments({ cohortId: null, ...page }),
      await tx.listCertificates({ status: null, issuedSince: null, ...page }),
      await tx.getCertificate(ID),
    ]);
    const times: unknown[] = [];
    JSON.stringify(found, (key, value) => {
      if (key.endsWith("At") && value !== null) times.push(value);
      return value;
    });
    expect(times).toHaveLength(13);
    for (const time of times) expect(time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(found[1]).toMatchObject({
      attemptHistory: [
        { startedAt: "2026-12-17T09:30:00.123Z", finishedAt: "2026-12-17T09:30:00.000Z" },
        { startedAt: "2026-12-17T09:30:00.000Z", finishedAt: null },
      ],
    });
  });
});
