import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasPermission } from "@/server/authz/permissions";
import { INTEGRATION_SCOPES, MEMBER_ROLES } from "@/server/db/schema";
import { SCOPE_PERMISSIONS } from "@/server/integrations/api/access";
import { API_ROUTES } from "@/server/integrations/api/routes";
import { createApiService, type ApiService } from "@/server/integrations/api/service";
import { createPgApiStore, type ApiClient, type ApiPool } from "@/server/integrations/api/store";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { captureLogs } from "@/server/log/logger";
import { ALL_SCOPES, INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.7: the external API on real PostgreSQL, as the real API role (session-level role
 * switch; the role has no login). Data is COMMITTED and several connections are used. Waiting
 * is proven with pg_blocking_pids, never assumed from timing.
 *
 * Isolation: the file holds the processor queue lock; its organizations are deleted afterwards.
 */
const APP_NAME = `api-test-${randomUUID().slice(0, 8)}`;
const REPLAY = "POST /v1/events/{eventId}/replay";
const ENROLL = "POST /v1/enrollments";

interface Options {
  key?: string;
  body?: unknown;
  query?: string;
  scopes?: string[];
  id?: string;
  /** Default: the service on the plain pool. */
  via?: ApiService;
}
type Json = Record<string, unknown>;

describe.skipIf(!hasTestDatabase)("Stage 13.7 external API (real PostgreSQL)", () => {
  let releaseQueueLock: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  let pool: pg.Pool;
  let service: ApiService;
  let A: Org;
  let B: Org;
  const orgs: Org[] = [];
  const clients: pg.Client[] = [];

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    admin = await connect();
    const url = new URL(TEST_DB.admin!);
    url.searchParams.set("options", `-c role=${INTEGRATION_ROLES.api}`);
    pool = new pg.Pool({
      connectionString: url.toString(),
      max: 12,
      application_name: APP_NAME,
    });
    service = createApiService({
      store: createPgApiStore(pool as unknown as ApiPool),
      edge: new FakeEdgeStore(),
      limits: { api_read: 10_000, api_write: 10_000 },
    });
    A = await newOrg("apia");
    B = await newOrg("apib");
  });

  afterAll(async () => {
    await pool?.end();
    if (orgs.length > 0) {
      await q("DELETE FROM organizations WHERE id = ANY($1)", [orgs.map((o) => o.id)]);
      const people = orgs.flatMap((o) => [o.owner, o.admin, o.coordinator, o.learner1, o.learner2]);
      await q("DELETE FROM users WHERE id = ANY($1)", [people]);
    }
    for (const c of clients) await c.end().catch(() => undefined);
    await releaseQueueLock?.();
  });

  // ------------------------------------------------------------------------------ helpers
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

  async function connect(): Promise<pg.Client> {
    const c = new pg.Client({ connectionString: TEST_DB.admin });
    await c.connect();
    clients.push(c);
    return c;
  }

  async function newOrg(label: string): Promise<Org> {
    await q("BEGIN");
    try {
      const o = await new Session(admin).createOrg(label);
      await q("COMMIT");
      orgs.push(o);
      return o;
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  async function failedEvent(o: Org, replays = 0): Promise<string> {
    const id = randomUUID();
    await q(
      `INSERT INTO inbound_events (id, organization_id, integration_id, delivery_id, event_type,
                                   payload, payload_sha256, status, attempts, replay_count,
                                   last_error_code, completed_at)
       VALUES ($1,$2,$3,$4,'enrollment.requested',$5::jsonb,$6,'failed',1,$7,'internal',now())`,
      [
        id,
        o.id,
        o.integration,
        `dlv-${id}`,
        JSON.stringify({ cohortId: o.cohort, learnerId: o.learner2 }),
        "a".repeat(64),
        replays,
      ],
    );
    return id;
  }

  async function call(o: Org, routeKey: string, options: Options = {}) {
    const body = options.body === undefined ? "" : JSON.stringify(options.body);
    const r = await (options.via ?? service).handle({
      routeKey,
      pathParameters: { eventId: options.id, certificateId: options.id },
      query: new URLSearchParams(options.query ?? ""),
      headers: new Headers({
        "content-type": "application/json",
        ...(options.key ? { "idempotency-key": options.key } : {}),
      }),
      rawBody: Buffer.from(body),
      caller: {
        clientId: o.clientId,
        scopes: options.scopes ?? ALL_SCOPES,
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      },
      requestId: "req-db",
    });
    const error = (r.body as { error?: { code: string } }).error;
    return {
      ...r,
      code: error?.code,
      data: (r.body as { data?: unknown }).data,
      stored: r.headers["idempotency-replayed"] === "true",
    };
  }
  const replay = (o: Org, id: string, key: string, body?: unknown, scopes?: string[]) =>
    call(o, REPLAY, { id, key, body, scopes });

  const state = async (id: string) =>
    (await q("SELECT status::text, replay_count FROM inbound_events WHERE id=$1", [id])).rows[0];
  const audits = async (id: string) =>
    (
      await q(
        "SELECT details->>'source' AS source FROM audit_events WHERE action='integration.event_replayed' AND target_id=$1",
        [id],
      )
    ).rows;
  const storedKeys = async (o: Org, key: string) =>
    (
      await q(
        "SELECT status, response_status FROM api_idempotency_keys WHERE integration_id=$1 AND key=$2",
        [o.integration, key],
      )
    ).rows;

  /**
   * The same service, but `query` sees every statement of the connection first and may replace it.
   * Everything else is the real connection.
   */
  function serviceWith(
    query: (c: pg.PoolClient, text: string, params?: unknown[]) => Promise<unknown>,
  ): ApiService {
    const wrapped: ApiPool = {
      async connect() {
        const c = await pool.connect();
        return {
          query: ((text: string, params?: unknown[]) =>
            query(c, text, params)) as ApiClient["query"],
          release: (broken) => c.release(broken),
          on: (event, listener) => c.on(event, listener),
          removeListener: (event, listener) => c.removeListener(event, listener),
        };
      },
    };
    return createApiService({
      store: createPgApiStore(wrapped),
      edge: new FakeEdgeStore(),
      limits: { api_read: 10_000, api_write: 10_000 },
    });
  }

  const expireKey = (o: Org, key: string) =>
    q(
      `UPDATE api_idempotency_keys
          SET created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'
        WHERE integration_id=$1 AND key=$2`,
      [o.integration, key],
    );
  const failAgain = (id: string) =>
    q("UPDATE inbound_events SET status='failed', completed_at=now() WHERE id=$1", [id]);

  /** Starts a request, makes it wait for the event, runs `meanwhile`, then frees the event. */
  async function whileWaiting<T>(id: string, start: () => Promise<T>, meanwhile: () => unknown) {
    const blocker = await connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM inbound_events WHERE id=$1 FOR UPDATE", [id]);
    const waiting = start();
    try {
      await waitForBlocked(1);
      await meanwhile();
    } finally {
      await blocker.query("COMMIT");
    }
    return waiting;
  }

  /** Waits until `n` API connections are blocked by another session. */
  async function waitForBlocked(n: number) {
    for (let i = 0; i < 200; i++) {
      const { rows } = await q(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0`,
        [APP_NAME],
      );
      if (rows[0].n >= n) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("No request is waiting");
  }

  // -------------------------------------------------------------------------------- replay
  it("runs as the API role", async () => {
    expect((await pool.query("SELECT current_user AS u")).rows[0].u).toBe(INTEGRATION_ROLES.api);
  });

  it("same key: same answer, one replay, one audit entry, also after the event moved on", async () => {
    const id = await failedEvent(A);
    const first = await replay(A, id, "same-1");
    expect(first).toMatchObject({ status: 202, data: { eventId: id, status: "pending" } });
    expect(first.stored).toBe(false);

    const again = await replay(A, id, "same-1");
    expect(again).toMatchObject({ status: 202, body: first.body, stored: true });
    // Processed and failed again: the old key still does nothing.
    await q("UPDATE inbound_events SET status='failed', completed_at=now() WHERE id=$1", [id]);
    expect(await replay(A, id, "same-1")).toMatchObject({ status: 202, stored: true });
    expect(await state(id)).toEqual({ status: "failed", replay_count: 1 });
    expect(await audits(id)).toEqual([{ source: "api" }]);
  });

  it("same key with another event or body: 422 and nothing happens", async () => {
    const [one, two] = [await failedEvent(A), await failedEvent(A)];
    expect((await replay(A, one, "reuse-1")).status).toBe(202);
    const other = await replay(A, two, "reuse-1");
    expect([other.status, other.code]).toEqual([422, "idempotency_key_reused"]);
    expect((await replay(A, one, "reuse-1", { expectedReplayCount: 0 })).status).toBe(422);
    const enroll = { cohortId: A.cohort, learnerId: A.learner1 };
    expect((await call(A, ENROLL, { key: "reuse-1", body: enroll })).status).toBe(422);
    expect(await state(two)).toEqual({ status: "failed", replay_count: 0 });
    expect(await audits(two)).toEqual([]);
  });

  it("new key for a waiting, running or finished event: 409, unchanged, key not stored", async () => {
    const id = await failedEvent(A);
    expect((await replay(A, id, "new-1")).status).toBe(202);
    for (const status of ["pending", "processing", "retrying", "succeeded"]) {
      await q(
        `UPDATE inbound_events SET status=$2::inbound_event_status, attempts=1,
                claim_token = CASE WHEN $2='processing' THEN gen_random_uuid() END,
                lease_expires_at = CASE WHEN $2='processing' THEN now() + interval '5 minutes' END,
                completed_at = CASE WHEN $2='succeeded' THEN now() END WHERE id=$1`,
        [id, status],
      );
      const r = await replay(A, id, "new-2");
      expect([status, r.status, r.code]).toEqual([status, 409, "event_not_replayable"]);
    }
    expect(await state(id)).toEqual({ status: "succeeded", replay_count: 1 });
    expect(await audits(id)).toHaveLength(1);
    expect(await storedKeys(A, "new-2")).toEqual([]);
  });

  it("ten simultaneous requests with one key: one replay, ten equal answers", async () => {
    const id = await failedEvent(A);
    const all = await Promise.all(Array.from({ length: 10 }, () => replay(A, id, "many-1")));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(202));
    for (const r of all) expect(r.body).toEqual(all[0].body);
    expect(all.filter((r) => !r.stored)).toHaveLength(1);
    expect(await state(id)).toEqual({ status: "pending", replay_count: 1 });
    expect(await audits(id)).toHaveLength(1);
  });

  it("ten simultaneous requests with ten keys: one replay, nine refusals", async () => {
    const id = await failedEvent(A);
    const all = await Promise.all(
      Array.from({ length: 10 }, (_, i) => replay(A, id, `multi-${i}`)),
    );
    expect(all.filter((r) => r.status === 202)).toHaveLength(1);
    expect(all.filter((r) => r.code === "event_not_replayable")).toHaveLength(9);
    expect(await state(id)).toEqual({ status: "pending", replay_count: 1 });
    expect(await audits(id)).toHaveLength(1);
  });

  it("expectedReplayCount stops a replay that is based on old information", async () => {
    const id = await failedEvent(A, 1);
    const stale = await replay(A, id, "exp-1", { expectedReplayCount: 0 });
    expect([stale.status, stale.code]).toEqual([409, "event_changed"]);
    expect(await state(id)).toEqual({ status: "failed", replay_count: 1 });
    expect(await audits(id)).toEqual([]);
    expect((await replay(A, id, "exp-1", { expectedReplayCount: 1 })).status).toBe(202);
    expect(await state(id)).toEqual({ status: "pending", replay_count: 2 });
  });

  it("after 24 hours the key counts as new; the event's own state still protects it", async () => {
    const id = await failedEvent(A);
    expect((await replay(A, id, "old-1")).status).toBe(202);
    const { rows } = await q(
      "SELECT extract(epoch FROM expires_at - created_at)::int AS s FROM api_idempotency_keys WHERE key='old-1'",
    );
    expect(rows[0].s).toBe(24 * 3600);
    await q(
      "UPDATE api_idempotency_keys SET created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' WHERE key='old-1'",
    );
    expect(await replay(A, id, "old-1")).toMatchObject({
      status: 409,
      code: "event_not_replayable",
    });
    expect(await state(id)).toEqual({ status: "pending", replay_count: 1 });
  });

  it("ten simultaneous requests with an expired key run once more, not ten times", async () => {
    const id = await failedEvent(A);
    expect((await replay(A, id, "old-2")).status).toBe(202);
    await failAgain(id);
    await expireKey(A, "old-2");
    const all = await Promise.all(Array.from({ length: 10 }, () => replay(A, id, "old-2")));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(202));
    expect(all.filter((r) => !r.stored)).toHaveLength(1);
    expect(await state(id)).toEqual({ status: "pending", replay_count: 2 });
    expect(await audits(id)).toHaveLength(2);
  });

  it("an expired key with an old expectedReplayCount changes nothing", async () => {
    const id = await failedEvent(A);
    const body = { expectedReplayCount: 0 };
    expect((await replay(A, id, "old-3", body)).status).toBe(202);
    await failAgain(id);
    await expireKey(A, "old-3");
    expect(await replay(A, id, "old-3", body)).toMatchObject({
      status: 409,
      code: "event_changed",
    });
    expect(await state(id)).toEqual({ status: "failed", replay_count: 1 });
    expect(await audits(id)).toHaveLength(1);
  });

  it("two simultaneous requests with one key and different content: one effect, one 422", async () => {
    const id = await failedEvent(A);
    const both = await Promise.all([
      replay(A, id, "mixed-1"),
      replay(A, id, "mixed-1", { expectedReplayCount: 0 }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 422]);
    expect(await state(id)).toEqual({ status: "pending", replay_count: 1 });
    expect(await audits(id)).toHaveLength(1);
  });

  // ------------------------------------------------------------------- broken connections
  it("the connection is closed while the request waits: 503, undone, the same key then works", async () => {
    const id = await failedEvent(A);
    // Without a listener of the store, this raises an uncaught error and the test run fails.
    const kill = async () => {
      const { rows } = await q(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0`,
        [APP_NAME],
      );
      expect(rows).toHaveLength(1);
    };
    const r = await whileWaiting(id, () => replay(A, id, "dead-1"), kill);
    expect([r.status, r.code, r.headers["retry-after"]]).toEqual([
      503,
      "temporarily_unavailable",
      "5",
    ]);
    expect(await state(id)).toEqual({ status: "failed", replay_count: 0 });
    expect(await audits(id)).toEqual([]);
    expect(await storedKeys(A, "dead-1")).toEqual([]);

    expect(await replay(A, id, "dead-1")).toMatchObject({ status: 202, stored: false });
    expect(await state(id)).toEqual({ status: "pending", replay_count: 1 });
    expect(await audits(id)).toHaveLength(1);
  });

  it("the connection is closed between the change and COMMIT: undone, one effect after a retry", async () => {
    const id = await failedEvent(A);
    let listeners = 0;
    const via = serviceWith(async (c, text, params) => {
      if (
        text === "COMMIT" &&
        (await c.query("SELECT current_setting('app.org_id', true) AS o")).rows[0].o
      ) {
        const { rows } = await c.query("SELECT pg_backend_pid() AS pid");
        const gone = new Promise((resolve) => c.once("end", resolve));
        // While no query runs, only the "error" event can tell. This is the store's listener:
        listeners = c.listenerCount("error");
        await q("SELECT pg_terminate_backend($1)", [rows[0].pid]);
        await gone;
      }
      return c.query(text, params);
    });
    const r = await call(A, REPLAY, { id, key: "dead-2", via });
    expect([r.status, r.code]).toEqual([503, "temporarily_unavailable"]);
    expect(listeners).toBe(1);
    expect(await state(id)).toEqual({ status: "failed", replay_count: 0 });
    expect(await storedKeys(A, "dead-2")).toEqual([]);
    expect(await replay(A, id, "dead-2")).toMatchObject({ status: 202, stored: false });
    expect(await audits(id)).toHaveLength(1);
  });

  it("COMMIT was saved but its confirmation got lost: the same key returns the stored answer", async () => {
    const id = await failedEvent(A);
    let writing = false;
    const via = serviceWith(async (c, text, params) => {
      writing ||= text.includes("api_replay_event");
      const result = await c.query(text, params);
      if (text === "COMMIT" && writing) throw new Error("Connection terminated unexpectedly");
      return result;
    });
    expect((await call(A, REPLAY, { id, key: "dead-3", via })).status).toBe(503);
    expect(await replay(A, id, "dead-3")).toMatchObject({ status: 202, stored: true });
    expect(await state(id)).toEqual({ status: "pending", replay_count: 1 });
    expect(await audits(id)).toHaveLength(1);
  });

  it("a first access check that hangs is ended by PostgreSQL: 503, connection free again", async () => {
    let pid = 0;
    const via = serviceWith(async (c, text, params) => {
      if (!text.includes("api_authorization_snapshot")) return c.query(text, params);
      pid = (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      return c.query("SELECT pg_sleep(60)");
    });
    const { result: r, lines } = await captureLogs(() => call(A, "GET /v1/events", { via }));
    expect([r.status, r.code]).toEqual([503, "temporarily_unavailable"]);
    expect(lines[0]).toMatchObject({ errorCategory: "statement_timeout", dbCode: "57014" });
    const { rows } = await q("SELECT state FROM pg_stat_activity WHERE pid = $1", [pid]);
    expect(rows).toEqual([{ state: "idle" }]); // not "idle in transaction"
    expect((await call(A, "GET /v1/events")).status).toBe(200);
  }, 20_000);

  // The acting member cannot change meanwhile: the database refuses that for as long as the member
  // acts for an integration. Scopes and status wait for this request's lock on the integration.
  it("the client is revoked while the request waits for the event: 401, all undone", async () => {
    const org = await newOrg("apichg");
    const id = await failedEvent(org);
    const revoke = () =>
      q(
        "UPDATE integration_api_clients SET status='revoked', revoked_at=now() WHERE cognito_client_id=$1",
        [org.clientId],
      );
    const r = await whileWaiting(id, () => replay(org, id, "change-1"), revoke);
    expect([r.status, r.code]).toEqual([401, "invalid_token"]);
    expect(await state(id)).toEqual({ status: "failed", replay_count: 0 });
    expect(await audits(id)).toEqual([]);
    expect(await storedKeys(org, "change-1")).toEqual([]);
  });

  it("the organization is suspended while the request waits for the event: 403, all undone", async () => {
    const org = await newOrg("apisus");
    const id = await failedEvent(org);
    const blocker = await connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM inbound_events WHERE id=$1 FOR UPDATE", [id]);
    const waiting = replay(org, id, "wait-1");
    await waitForBlocked(1);
    await q("UPDATE organizations SET status='suspended' WHERE id=$1", [org.id]);
    await blocker.query("COMMIT");
    const r = await waiting;
    expect([r.status, r.code]).toEqual([403, "organization_suspended"]);
    expect(await state(id)).toEqual({ status: "failed", replay_count: 0 });
    expect(await audits(id)).toEqual([]);
    expect(await storedKeys(org, "wait-1")).toEqual([]);
  });

  it("a lock that is not released in time: 503 with Retry-After, nothing saved", async () => {
    const id = await failedEvent(A);
    const blocker = await connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM inbound_events WHERE id=$1 FOR UPDATE", [id]);
    const r = await replay(A, id, "slow-1");
    await blocker.query("ROLLBACK");
    expect([r.status, r.code, r.headers["retry-after"]]).toEqual([
      503,
      "temporarily_unavailable",
      "5",
    ]);
    expect(await storedKeys(A, "slow-1")).toEqual([]);
    expect((await replay(A, id, "slow-1")).status).toBe(202); // the same key works afterwards
  }, 20_000);

  // -------------------------------------------------------------------------------- access
  it("revocation works on the next request, also for a stored answer", async () => {
    const org = await newOrg("apirev");
    const id = await failedEvent(org);
    expect((await replay(org, id, "rev-1")).status).toBe(202);
    const expectBoth = async (status: number, code: string) => {
      const [stored, read] = [await replay(org, id, "rev-1"), await call(org, "GET /v1/events")];
      expect([stored.status, stored.code]).toEqual([status, code]);
      expect([read.status, read.code]).toEqual([status, code]);
    };
    const set = (column: string, value: unknown) =>
      q(`UPDATE integrations SET ${column}=$2 WHERE id=$1`, [org.integration, value]);

    await set("scopes", ["members.read", "enrollments.write"]);
    await expectBoth(403, "insufficient_scope");
    await set("scopes", ALL_SCOPES);
    await q("UPDATE integrations SET status='disabled', disabled_at=now() WHERE id=$1", [
      org.integration,
    ]);
    await expectBoth(403, "integration_disabled");
    await q("UPDATE integrations SET status='active', disabled_at=NULL WHERE id=$1", [
      org.integration,
    ]);
    expect(await replay(org, id, "rev-1")).toMatchObject({ status: 202, stored: true });
    await q(
      "UPDATE integration_api_clients SET status='revoked', revoked_at=now() WHERE cognito_client_id=$1",
      [org.clientId],
    );
    await expectBoth(401, "invalid_token");
  });

  it("a scope removed after the first check gives no stored answer", async () => {
    const org = await newOrg("apirace");
    const id = await failedEvent(org);
    expect((await replay(org, id, "race-1")).status).toBe(202);
    const via = serviceWith(async (c, text, params) => {
      if (text.startsWith("BEGIN ISOLATION")) {
        await q("UPDATE integrations SET scopes='{events.read}' WHERE id=$1", [org.integration]);
      }
      return c.query(text, params);
    });
    const r = await call(org, REPLAY, { id, key: "race-1", via });
    expect([r.status, r.code]).toEqual([403, "insufficient_scope"]);
  });

  it("every route needs its scope in the token AND in PostgreSQL", async () => {
    const org = await newOrg("apiscp");
    const setScopes = (scopes: string[]) =>
      q("UPDATE integrations SET scopes=$2 WHERE id=$1", [org.integration, scopes]);
    for (const [route, { scope }] of Object.entries(API_ROUTES)) {
      if (scope === null) continue;
      const others = ALL_SCOPES.filter((s) => s !== scope);
      const o = { key: randomUUID(), id: randomUUID() };
      const missing = [route, 403, "insufficient_scope"];
      const inToken = await call(org, route, { ...o, scopes: others });
      expect([route, inToken.status, inToken.code]).toEqual(missing);
      await setScopes(others);
      const inDatabase = await call(org, route, o);
      expect([route, inDatabase.status, inDatabase.code]).toEqual(missing);
      await setScopes(ALL_SCOPES);
    }
  });

  it("the scope rules in TypeScript and in PostgreSQL are the same for every role", async () => {
    for (const scope of INTEGRATION_SCOPES) {
      const { rows } = await q("SELECT app.integration_scope_roles($1)::text[] AS roles", [scope]);
      const allowed = MEMBER_ROLES.filter((r) => hasPermission(r, SCOPE_PERMISSIONS[scope]));
      expect([scope, [...rows[0].roles].sort()]).toEqual([scope, [...allowed].sort()]);
    }
  });

  it("another organization's ids are unknown, and its keys are separate", async () => {
    const theirs = await failedEvent(B);
    expect((await replay(A, theirs, "cross-1")).status).toBe(404);
    expect((await call(A, "GET /v1/events/{eventId}", { id: theirs })).status).toBe(404);
    const cert = "GET /v1/certificates/{certificateId}";
    expect((await call(A, cert, { id: B.certificate })).status).toBe(404);
    const enroll = async (cohortId: string, learnerId: string) =>
      (await call(A, ENROLL, { key: randomUUID(), body: { cohortId, learnerId } })).code;
    expect(await enroll(B.cohort, A.learner2)).toBe("cohort_not_found");
    expect(await enroll(A.cohort, B.learner2)).toBe("learner_not_found");
    expect((await call(A, "GET /v1/events", { query: `cursor=${theirs}` })).status).toBe(400);
    expect(await state(theirs)).toEqual({ status: "failed", replay_count: 0 });

    const mine = await failedEvent(A);
    expect((await replay(A, mine, "shared-key")).stored).toBe(false);
    expect(await replay(B, theirs, "shared-key")).toMatchObject({ status: 202, stored: false });
  });

  // ---------------------------------------------------------------------- other endpoints
  it("enrollment: created once, the same key repeats 201, a new key finds the enrollment", async () => {
    const body = { cohortId: B.cohort, learnerId: B.learner2 };
    const all = await Promise.all(
      Array.from({ length: 5 }, () => call(B, ENROLL, { key: "enroll-1", body })),
    );
    expect(all.map((r) => r.status)).toEqual(Array(5).fill(201));
    for (const r of all) expect(r.body).toEqual(all[0].body);
    const created = all[0].data as { enrollmentId: string; outcome: string };
    expect(created.outcome).toBe("created");
    const again = await call(B, ENROLL, { key: "enroll-2", body });
    expect([again.status, again.data]).toEqual([
      200,
      { enrollmentId: created.enrollmentId, outcome: "already_enrolled" },
    ]);
    const { rows } = await q(
      "SELECT details->>'source' AS source FROM audit_events WHERE action='enrollment.created' AND target_id=$1",
      [created.enrollmentId],
    );
    expect(rows).toEqual([{ source: "api" }]);
    const closed = { cohortId: B.closedCohort, learnerId: B.learner2 };
    const refused = await call(B, ENROLL, { key: "enroll-3", body: closed });
    expect([refused.status, refused.code]).toEqual([409, "enrollment_not_allowed"]);
    expect(await storedKeys(B, "enroll-3")).toEqual([]);
  });

  it("lists hold only the caller's rows, in pages, without personal data", async () => {
    const members = (await call(A, "GET /v1/members")).data as Json[];
    expect(members.map((m) => m.memberId).sort()).toEqual(
      [A.owner, A.admin, A.coordinator, A.learner1, A.learner2].sort(),
    );
    expect(Object.keys(members[0]).sort()).toEqual(["memberId", "role", "status"]);

    const seen: unknown[] = [];
    let query = "limit=2";
    for (let i = 0; i < 5; i++) {
      const r = await call(A, "GET /v1/members", { query });
      seen.push(...(r.data as Json[]).map((m) => m.memberId));
      const next = (r.body as { meta: { nextCursor: string | null } }).meta.nextCursor;
      if (!next) break;
      query = `limit=2&cursor=${next}`;
    }
    expect(seen).toEqual(members.map((m) => m.memberId));

    const events = (await call(A, "GET /v1/events", { query: "limit=100" })).data as Json[];
    const { rows } = await q("SELECT id FROM inbound_events WHERE organization_id=$1", [A.id]);
    expect(events.map((e) => e.eventId).sort()).toEqual(rows.map((r) => r.id).sort());
    const enrolled = await call(A, "GET /v1/enrollments", { query: `cohortId=${A.cohort}` });
    expect((enrolled.data as Json[]).map((e) => e.enrollmentId)).toEqual([A.enrollment]);
  });

  it("issuedSince filters on the issue date; revocations are found with status=revoked", async () => {
    const list = async (query: string) =>
      ((await call(A, "GET /v1/certificates", { query })).data as Json[]).map(
        (c) => c.certificateId,
      );
    const daysAgo = (n: number) =>
      encodeURIComponent(new Date(Date.now() - n * 864e5).toISOString());
    expect(await list("")).toEqual([A.certificate]); // issued 10 days ago
    expect(await list(`issuedSince=${daysAgo(11)}`)).toEqual([A.certificate]);
    expect(await list(`issuedSince=${daysAgo(9)}`)).toEqual([]);
    expect(await list("status=revoked")).toEqual([]);
    const one = await call(A, "GET /v1/certificates/{certificateId}", { id: A.certificate });
    expect(one.data).toMatchObject({
      learnerId: A.learner1,
      programId: A.program,
      status: "valid",
    });
  });

  it("every time in every answer is UTC with milliseconds", async () => {
    const id = await failedEvent(A);
    await q(
      `INSERT INTO inbound_event_attempts (organization_id, event_id, attempt_no, replay_no,
                                           finished_at, outcome, error_code)
       VALUES ($1,$2,1,0,now(),'permanent_error','internal')`,
      [A.id, id],
    );
    const found = new Map<string, unknown>();
    for (const [route, options] of [
      ["GET /v1/events", {}],
      ["GET /v1/events/{eventId}", { id }],
      ["GET /v1/enrollments", {}],
      ["GET /v1/certificates", {}],
      ["GET /v1/certificates/{certificateId}", { id: A.certificate }],
    ] as const) {
      const r = await call(A, route, options);
      expect([route, r.status]).toEqual([route, 200]);
      JSON.stringify(r.body, (key, value) => {
        if (key.endsWith("At") && value !== null) found.set(`${route} ${key}`, value);
        return value;
      });
    }
    expect([...found.keys()]).toEqual(
      expect.arrayContaining([
        "GET /v1/events receivedAt",
        "GET /v1/events/{eventId} startedAt",
        "GET /v1/events/{eventId} finishedAt",
        "GET /v1/enrollments enrolledAt",
        "GET /v1/certificates issuedAt",
        "GET /v1/certificates/{certificateId} issuedAt",
      ]),
    );
    for (const [where, time] of found) {
      expect([where, time]).toEqual([
        where,
        expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      ]);
    }
  });

  it("event detail and /v1/me; answers and logs hold no payload, key, name or email", async () => {
    const id = await failedEvent(A);
    const { text } = await captureLogs(async () => {
      const event = await call(A, "GET /v1/events/{eventId}", { id });
      expect(event.data).toMatchObject({ eventId: id, status: "failed", attemptHistory: [] });
      expect(JSON.stringify(event.body)).not.toContain(A.learner2);
      const me = await call(A, "GET /v1/me", { scopes: ["events.read"] });
      expect(me.data).toEqual({
        integrationName: "apia HR",
        organizationName: "Integration test apia",
        scopes: ["events.read"],
      });
      await replay(A, id, "log-key-12345");
    });
    expect(text).toContain(id);
    for (const leak of ["log-key-12345", "@", A.learner2, "apia HR"]) {
      expect(text).not.toContain(leak);
    }
  });
});
