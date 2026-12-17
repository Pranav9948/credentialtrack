import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EventQuery } from "@/server/integrations/events";
import {
  APP_ROLE,
  INTEGRATION_ROLES,
  Session,
  inTransaction,
  type Org,
} from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.6 Gate 2: the event list and detail service on real PostgreSQL, called exactly as the
 * web app calls it (restricted role, RLS). Data is COMMITTED, so several connections see it.
 *
 * Isolation: the file holds the processor queue lock; every organization is its own and is
 * deleted in afterAll. Synthetic data only.
 */
const PROCESSOR = INTEGRATION_ROLES.processor;
const MANAGERS = "ARRAY['owner','admin']::public.member_role[]";
const UNKNOWN = "Event not found.";

type Service = typeof import("@/server/integrations/events");
type Role = "owner" | "admin" | "coordinator" | "learner1" | "learner2";

describe.skipIf(!hasTestDatabase)("Stage 13.6 event service (real PostgreSQL)", () => {
  let releaseQueueLock: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  let svc: Service;
  let errors: typeof import("@/server/errors");
  let logs: typeof import("@/server/log/logger");
  let client: typeof import("@/server/db/client");
  const clients: pg.Client[] = [];
  const orgs: Org[] = [];

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/integrations/events");
    errors = await import("@/server/errors");
    logs = await import("@/server/log/logger");
    client = await import("@/server/db/client");
    admin = await connect();
  });

  afterAll(async () => {
    if (orgs.length > 0) {
      await q("DELETE FROM organizations WHERE id = ANY($1)", [orgs.map((o) => o.id)]);
      const people = orgs.flatMap((o) => [o.owner, o.admin, o.coordinator, o.learner1, o.learner2]);
      await q("DELETE FROM users WHERE id = ANY($1)", [people]);
    }
    for (const c of clients) await c.end().catch(() => undefined);
    await client?.getDb().$client.end();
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

  /** A committed organization without events. */
  async function newOrg(label: string): Promise<Org> {
    await q("BEGIN");
    try {
      const o = await new Session(admin).createOrg(label);
      await q("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
      await q("COMMIT");
      orgs.push(o);
      return o;
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  const as = (o: Org, who: Role | string = "owner") => ({
    user: { id: who in o ? o[who as Role] : who },
    org: { id: o.id },
  });

  const list = (o: Org, query: Partial<EventQuery> = {}, who: Role | string = "owner") =>
    svc.listEvents(as(o, who), { status: "all", page: 1, pageSize: 25, ...query });
  const get = (o: Org, id: string, who: Role | string = "owner") => svc.getEvent(as(o, who), id);
  const ids = async (o: Org, query: Partial<EventQuery> = {}) =>
    (await list(o, query)).items.map((e) => e.id);

  const failure = (work: Promise<unknown>) =>
    work.then(
      () => "no error",
      (e: Error & { code?: string }) => ({ code: e.code, message: e.message }),
    );
  const FORBIDDEN = {
    code: "FORBIDDEN",
    message: "Only owners and admins can view integration events.",
  };
  const NOT_FOUND = { code: "NOT_FOUND", message: UNKNOWN };

  interface EventOptions {
    type?: "ping" | "enrollment.requested";
    status?: "pending" | "processing" | "retrying" | "succeeded" | "failed" | "dead_lettered";
    integration?: string;
    receivedAt?: string;
    payload?: unknown;
    purged?: boolean;
    result?: unknown;
    error?: string | null;
    replays?: number;
    attempts?: number;
    due?: boolean;
    deliveryId?: string;
    sha?: string;
  }

  /** One event row (no attempts unless asked for with addAttempt). */
  async function addEvent(o: Org, options: EventOptions = {}): Promise<string> {
    const id = randomUUID();
    const { type = "enrollment.requested", status = "pending" } = options;
    const payload =
      options.payload ?? (type === "ping" ? {} : { cohortId: o.cohort, learnerId: o.learner2 });
    const final = ["succeeded", "failed", "dead_lettered"].includes(status);
    const held = status === "processing";
    await q(
      `INSERT INTO inbound_events (id, organization_id, integration_id, delivery_id, event_type,
          payload, payload_purged_at, payload_sha256, status, attempts, replay_count,
          last_error_code, result_ref, received_at, next_attempt_at, completed_at, claim_token,
          lease_expires_at)
       VALUES ($1,$2,$3,$4,$5, CASE WHEN $6::boolean THEN NULL ELSE $7::jsonb END,
               CASE WHEN $6::boolean THEN now() END, $8, $9::inbound_event_status, $10, $11, $12,
               $13::jsonb, coalesce($14::timestamptz, now()),
               now() + CASE WHEN $15::boolean THEN interval '-10 years' ELSE interval '1 day' END,
               CASE WHEN $16::boolean THEN now() END,
               CASE WHEN $17::boolean THEN gen_random_uuid() END,
               CASE WHEN $17::boolean THEN now() + interval '10 minutes' END)`,
      [
        id,
        o.id,
        options.integration ?? o.integration,
        options.deliveryId ?? `dlv-${id}`,
        type,
        options.purged ?? false,
        JSON.stringify(payload),
        options.sha ?? "a".repeat(64),
        status,
        options.attempts ?? (status === "pending" ? 0 : 1),
        options.replays ?? 0,
        options.error ?? null,
        options.result === undefined ? null : JSON.stringify(options.result),
        options.receivedAt ?? null,
        options.due ?? false,
        final,
        held,
      ],
    );
    return id;
  }

  async function addAttempt(
    o: Org,
    eventId: string,
    replayNo: number,
    attemptNo: number,
    outcome: string | null,
    error: string | null = null,
    startedAt = "2026-12-01T10:00:00Z",
  ) {
    await q(
      `INSERT INTO inbound_event_attempts (organization_id, event_id, replay_no, attempt_no,
                                           started_at, finished_at, outcome, error_code)
       VALUES ($1,$2,$3,$4,$5::timestamptz,
               CASE WHEN $6::text IS NULL THEN NULL ELSE $5::timestamptz + interval '2 seconds' END,
               $6,$7)`,
      [o.id, eventId, replayNo, attemptNo, startedAt, outcome, error],
    );
  }

  /** A second integration of the same organization. */
  async function addIntegration(o: Org, name: string): Promise<string> {
    const id = randomUUID();
    await q(
      `INSERT INTO integrations (id, organization_id, public_id, name, acting_user_id, scopes,
                                 allowed_event_types, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,'{events.read}','{ping}',$5)`,
      [id, o.id, `int_${randomUUID().replace(/-/g, "").slice(0, 22)}`, name, o.owner],
    );
    return id;
  }

  /** One statement without triggers (setup only), e.g. to choose an audit entry's time. */
  async function raw(sql: string, params: unknown[]) {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      const r = await q(sql, params);
      await q("COMMIT");
      return r;
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  /** Changes a membership, or removes it (null). */
  async function forceMember(o: Org, userId: string, change: string | null) {
    const where = "WHERE organization_id = $1 AND user_id = $2";
    const r = await raw(
      change === null
        ? `DELETE FROM memberships ${where}`
        : `UPDATE memberships SET ${change} ${where}`,
      [o.id, userId],
    );
    expect(r.rowCount).toBe(1);
  }

  async function beginWeb(c: pg.Client, o: Org, userId = o.owner) {
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
      [userId, o.id],
    );
    await c.query(`SET LOCAL ROLE ${APP_ROLE}`);
  }
  async function beginProcessor(c: pg.Client) {
    await c.query("BEGIN");
    await c.query(`SET LOCAL ROLE ${PROCESSOR}`);
  }
  const REPLAY = "SELECT app.integration_admin_replay($1, $2)";
  const ARCHIVE = "SELECT app.integration_archive($1, $2)";
  const CLAIM = "SELECT event_id, claim_token FROM app.processor_claim_events(1)";
  const FAIL = "SELECT event_status FROM app.processor_fail_event($1, $2, $3, $4)";

  async function web(o: Org, sql: string, params: unknown[]) {
    await beginWeb(admin, o);
    await q(sql, params);
    await q("COMMIT");
  }

  /** The work must finish while another transaction is still open: it does not wait. */
  async function withoutWaiting<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the read waited for a lock")), 5_000);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  // ================================================================================ access
  describe("who may read", () => {
    it.each(["owner", "admin"] as const)("the %s lists and opens events", async (role) => {
      const o = await newOrg(`ok-${role}`);
      const id = await addEvent(o);
      expect((await list(o, {}, role)).items.map((e) => e.id)).toEqual([id]);
      expect(await get(o, id, role)).toMatchObject({ id, status: "pending" });
    });

    it("other roles and strangers are refused, not shown an empty list", async () => {
      const o = await newOrg("denied");
      const id = await addEvent(o);
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        (await newOrg("denied-other")).owner,
        "assessor",
      ]);
      const assessor = orgs.at(-1)!.owner;
      for (const who of [o.coordinator, assessor, o.learner1, randomUUID()]) {
        expect(await failure(list(o, {}, who))).toEqual(FORBIDDEN);
        expect(await failure(get(o, id, who))).toEqual(FORBIDDEN);
        // An id that cannot exist gives no hint either.
        expect(await failure(get(o, "not-a-uuid", who))).toEqual(FORBIDDEN);
      }
    });

    it("access that ended after the page check is refused: disabled, changed role, removed", async () => {
      const o = await newOrg("ended");
      const id = await addEvent(o);
      const checked = as(o, "admin"); // the page has checked this caller already
      const query: EventQuery = { status: "all", page: 1, pageSize: 25 };
      expect((await svc.listEvents(checked, query)).total).toBe(1);
      for (const change of ["status = 'disabled'", "status = 'active', role = 'assessor'", null]) {
        await forceMember(o, o.admin, change);
        expect(await failure(svc.listEvents(checked, query))).toEqual(FORBIDDEN);
        expect(await failure(svc.getEvent(checked, id))).toEqual(FORBIDDEN);
      }
      await forceMember(o, o.owner, "status = 'disabled'");
      expect(await failure(list(o))).toEqual(FORBIDDEN);
    });

    it("a suspended organization is refused, and readable again afterwards", async () => {
      const o = await newOrg("suspended");
      const id = await addEvent(o);
      await q("UPDATE organizations SET status = 'suspended' WHERE id = $1", [o.id]);
      expect(await failure(list(o))).toEqual(FORBIDDEN);
      expect(await failure(get(o, id))).toEqual(FORBIDDEN);
      await q("UPDATE organizations SET status = 'active' WHERE id = $1", [o.id]);
      expect(await ids(o)).toEqual([id]);
    });
  });

  // ================================================================================ tenants
  describe("tenant isolation", () => {
    it("a foreign event or integration behaves exactly like an invented one", async () => {
      const a = await newOrg("tenant-a");
      const b = await newOrg("tenant-b");
      const mine = await addEvent(a);
      const foreign = await addEvent(b, { status: "failed", error: "cohort_not_found" });

      for (const id of [foreign, randomUUID(), "not-a-uuid", ""]) {
        expect(await failure(get(a, id))).toEqual(NOT_FOUND);
      }
      const byForeign = await list(a, { integration: b.integration });
      const byInvented = await list(a, { integration: randomUUID() });
      expect(byForeign).toEqual(byInvented);
      expect(byForeign).toMatchObject({ integrationIgnored: true, total: 1 });
      expect(byForeign.items.map((e) => e.id)).toEqual([mine]);
      expect(byForeign.integrations.map((i) => i.id)).toEqual([a.integration]);
      expect(await ids(a, { status: "failed" })).toEqual([]);
    });

    it("a manager of two organizations sees only the current one", async () => {
      const a = await newOrg("two-a");
      const b = await newOrg("two-b");
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')", [
        b.id,
        a.admin,
      ]);
      const [inA, inB] = [await addEvent(a), await addEvent(b)];
      expect((await list(a, {}, a.admin)).items.map((e) => e.id)).toEqual([inA]);
      expect((await list(b, {}, a.admin)).items.map((e) => e.id)).toEqual([inB]);
      expect(await failure(get(a, inB, a.admin))).toEqual(NOT_FOUND);
      expect(await failure(get(b, inA, a.admin))).toEqual(NOT_FOUND);
    });

    it("a cohort or learner of another organization is never named", async () => {
      const a = await newOrg("names-a");
      const b = await newOrg("names-b");
      const id = await addEvent(a, { payload: { cohortId: b.cohort, learnerId: b.learner1 } });
      const invented = await addEvent(a, {
        payload: { cohortId: randomUUID(), learnerId: randomUUID() },
      });
      const detail = await get(a, id);
      expect(detail.request).toEqual({ cohort: null, learner: null });
      expect((await get(a, invented)).request).toEqual(detail.request);
      expect(JSON.stringify(detail)).not.toMatch(new RegExp(`${b.cohort}|${b.learner1}|names-b`));
      // Also when the reader manages both organizations.
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')", [
        b.id,
        a.admin,
      ]);
      expect((await get(a, id, a.admin)).request).toEqual({ cohort: null, learner: null });
    });
  });

  // ================================================================================ list
  describe("list", () => {
    it("empty: no events, no match, no integrations", async () => {
      const o = await newOrg("empty");
      const none = { items: [], total: 0, limited: false, page: 1, integrationIgnored: false };
      expect(await list(o)).toMatchObject(none);
      await addEvent(o);
      expect(await list(o, { status: "failed", page: 7 })).toMatchObject(none);
      await q("DELETE FROM integrations WHERE organization_id = $1", [o.id]);
      expect(await list(o)).toMatchObject({ ...none, integrations: [] });
    });

    it("every filter alone and together", async () => {
      const o = await newOrg("filters");
      const second = await addIntegration(o, "AAA second");
      const id: Record<string, string> = {};
      for (const status of [
        "pending",
        "processing",
        "retrying",
        "succeeded",
        "failed",
        "dead_lettered",
      ] as const) {
        id[status] = await addEvent(o, { status, receivedAt: "2026-11-10T12:00:00Z" });
      }
      id.ping = await addEvent(o, {
        type: "ping",
        status: "failed",
        integration: second,
        receivedAt: "2026-11-12T00:00:00Z",
      });
      const set = async (f: Partial<EventQuery>) => (await ids(o, f)).sort();
      const sorted = (...keys: string[]) => keys.map((k) => id[k]).sort();

      for (const s of [
        "pending",
        "processing",
        "retrying",
        "succeeded",
        "dead_lettered",
      ] as const) {
        expect(await set({ status: s })).toEqual([id[s]]);
      }
      expect(await set({ status: "failed" })).toEqual(sorted("failed", "ping"));
      expect(await set({ status: "needs_attention" })).toEqual(
        sorted("failed", "dead_lettered", "ping"),
      );
      expect(await set({ type: "ping" })).toEqual([id.ping]);
      expect(await set({ type: "enrollment.requested" })).toHaveLength(6);
      expect(await set({ integration: second })).toEqual([id.ping]);
      expect(await set({ integration: o.integration.toUpperCase() })).toHaveLength(6);
      expect(await set({ from: "2026-11-11" })).toEqual([id.ping]);
      expect(await set({ to: "2026-11-11" })).toHaveLength(6);
      expect(
        await set({
          status: "needs_attention",
          type: "enrollment.requested",
          integration: o.integration,
          from: "2026-11-10",
          to: "2026-11-10",
        }),
      ).toEqual(sorted("failed", "dead_lettered"));
      expect(await set({ status: "pending", integration: second })).toEqual([]);
      expect((await list(o)).integrations.map((i) => i.name)).toEqual(["AAA second", "filters HR"]);
    });

    it("dates are whole UTC days, both included", async () => {
      const o = await newOrg("dates");
      const first = await addEvent(o, { receivedAt: "2026-11-10T00:00:00Z" });
      const last = await addEvent(o, { receivedAt: "2026-11-10T23:59:59.999999Z" });
      await addEvent(o, { receivedAt: "2026-11-09T23:59:59.999999Z" });
      await addEvent(o, { receivedAt: "2026-11-11T00:00:00Z" });
      expect(await ids(o, { from: "2026-11-10", to: "2026-11-10" })).toEqual([last, first]);
    });

    it("shows the newest attempt, the retry time only while waiting, and a text reason", async () => {
      const o = await newOrg("columns");
      const waiting = await addEvent(o, {
        status: "retrying",
        error: "db_deadlock",
        replays: 1,
        attempts: 2,
        receivedAt: "2026-11-03T00:00:00Z",
      });
      await addAttempt(o, waiting, 0, 6, "transient_error", "internal", "2026-11-03T09:00:00Z");
      await addAttempt(o, waiting, 1, 1, "transient_error", "internal", "2026-11-04T09:00:00Z");
      await addAttempt(o, waiting, 1, 2, "transient_error", "db_deadlock", "2026-11-05T09:00:00Z");
      const running = await addEvent(o, {
        status: "processing",
        receivedAt: "2026-11-02T00:00:00Z",
      });
      await addAttempt(o, running, 0, 1, null, null, "2026-11-02T09:00:00Z");
      const done = await addEvent(o, {
        type: "ping",
        status: "failed",
        error: "a_code_from_the_future",
        receivedAt: "2026-11-01T00:00:00Z",
      });

      const { items } = await list(o);
      expect(items[0]).toEqual({
        id: waiting,
        type: "enrollment.requested",
        integration: { id: o.integration, name: "columns HR", status: "active" },
        status: "retrying",
        attempts: 2,
        maxAttempts: 6,
        replayCount: 1,
        receivedAt: new Date("2026-11-03T00:00:00Z"),
        lastProcessedAt: new Date("2026-11-05T09:00:02Z"),
        nextRetryAt: expect.any(Date),
        reason: "A temporary technical problem stopped the processing.",
      });
      expect(items[1]).toMatchObject({
        id: running,
        lastProcessedAt: new Date("2026-11-02T09:00:00Z"), // still running: its start
        nextRetryAt: null,
        reason: null,
      });
      expect(items[2]).toMatchObject({
        id: done,
        lastProcessedAt: null,
        nextRetryAt: null,
        reason: "The event could not be processed.",
      });
      expect(JSON.stringify(items)).not.toMatch(/db_deadlock|a_code_from_the_future/);
    });

    it("pages without gaps or duplicates, also with equal times; 1,000 and 1,001 matches", async () => {
      const o = await newOrg("paging");
      const fill = (from: number, to: number) =>
        q(
          // Ten events share each second.
          `INSERT INTO inbound_events (organization_id, integration_id, delivery_id, event_type,
                                       payload, payload_sha256, next_attempt_at, received_at)
           SELECT $1, $2, 'bulk-' || g, 'ping', '{}', repeat('a', 64), now() + interval '1 day',
                  timestamptz '2026-11-01 00:00:00Z' + (g / 10) * interval '1 second'
             FROM generate_series($3::int, $4::int) g`,
          [o.id, o.integration, from, to],
        );
      await fill(1, 1_000);
      const expected = async () =>
        (
          await q(
            `SELECT id FROM inbound_events WHERE organization_id = $1
              ORDER BY received_at DESC, id DESC LIMIT 1000`,
            [o.id],
          )
        ).rows.map((r) => r.id);

      expect(await list(o)).toMatchObject({ total: 1_000, limited: false });
      await fill(1_001, 1_001);
      expect(await list(o)).toMatchObject({ total: 1_000, limited: true });

      for (const pageSize of [25, 100]) {
        const seen: string[] = [];
        for (let page = 1; page <= 1_000 / pageSize; page++) {
          const r = await list(o, { page, pageSize });
          expect(r).toMatchObject({ page, pageSize, total: 1_000, limited: true });
          expect(r.items).toHaveLength(pageSize);
          seen.push(...r.items.map((e) => e.id));
        }
        expect(seen).toEqual(await expected());
      }
      // The 1,001st cannot be reached; a page that is too far becomes the last one.
      const last = await list(o, { page: 40 });
      const beyond = await list(o, { page: 9_999_999 });
      expect(beyond).toEqual(last);
      // A last page that is not full.
      const part = await list(o, { to: "2026-11-01", pageSize: 100, page: 3, type: "ping" });
      expect(part.items).toHaveLength(100);
    });

    it("a last page that is only partly filled", async () => {
      const o = await newOrg("partial");
      for (let i = 0; i < 27; i++) await addEvent(o, { type: "ping" });
      const second = await list(o, { page: 2 });
      expect(second).toMatchObject({ total: 27, limited: false, page: 2 });
      expect(second.items).toHaveLength(2);
      expect((await list(o, { page: 3 })).page).toBe(2);
    });
  });

  // ================================================================================ detail
  describe("detail", () => {
    it("an enrollment event with its replays, audit entries and names", async () => {
      const o = await newOrg("detail");
      const id = await addEvent(o, {
        status: "succeeded",
        replays: 1,
        receivedAt: "2026-11-01T00:00:00Z",
        result: { enrollmentId: o.enrollment, outcome: "created" },
      });
      await addAttempt(o, id, 0, 1, "lease_expired", "lease_expired");
      await addAttempt(o, id, 0, 2, "permanent_error", "cohort_not_found");
      await addAttempt(o, id, 1, 1, "succeeded");
      const audit = (action: string, actor: string | null, at: string, details: object) =>
        raw(
          `INSERT INTO audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                     details, created_at)
           VALUES ($1,$2,$3,'inbound_event',$4,$5::jsonb,$6)`,
          [o.id, actor, action, id, JSON.stringify(details), at],
        );
      await audit("integration.event_dead_lettered", null, "2026-11-02T00:00:00Z", {
        errorCode: "internal",
      });
      await audit("integration.event_replayed", o.admin, "2026-11-03T00:00:00Z", {
        source: "web",
        replayNo: 1,
      });
      await audit("integration.event_replayed", null, "2026-11-04T00:00:00Z", {
        source: "api",
        replayNo: 2,
      });
      await audit("integration.disabled", o.admin, "2026-11-05T00:00:00Z", {}); // another action

      const detail = await get(o, id.toUpperCase());
      expect(detail).toMatchObject({
        id,
        status: "succeeded",
        deliveryId: `dlv-${id}`,
        completedAt: expect.any(Date),
        dataDeletedAt: null,
        result: "created",
        request: {
          cohort: { id: o.cohort, name: "Open" },
          learner: { id: o.learner2, name: "detail learner" },
        },
        moreHistory: false,
        moreAudit: false,
      });
      expect(detail.history.map((a) => [a.replayNo, a.attemptNo, a.outcome, a.reason])).toEqual([
        [1, 1, "succeeded", null],
        [0, 2, "permanent_error", "The cohort was not found."],
        [0, 1, "lease_expired", "Processing stopped unexpectedly."],
      ]);
      expect(detail.audit).toEqual([
        {
          action: "replayed",
          at: new Date("2026-11-04T00:00:00Z"),
          actor: { kind: "former_member" },
          replayNo: 2,
          source: "api",
        },
        {
          action: "replayed",
          at: new Date("2026-11-03T00:00:00Z"),
          actor: { kind: "member", name: "detail admin" },
          replayNo: 1,
          source: "web",
        },
        {
          action: "dead_lettered",
          at: new Date("2026-11-02T00:00:00Z"),
          actor: { kind: "system" },
          replayNo: null,
          source: null,
        },
      ]);

      // The admin leaves the organization: no name any more.
      await forceMember(o, o.admin, null);
      expect((await get(o, id)).audit[1].actor).toEqual({ kind: "former_member" });
    });

    it.each([
      ["pending", null],
      ["processing", null],
      ["retrying", "db_conflict"],
      ["succeeded", null],
      ["failed", "business_rule"],
      ["dead_lettered", "internal"],
    ] as const)("status %s, without any attempt", async (status, error) => {
      const o = await newOrg(`st-${status.replace("_", "-")}`);
      const id = await addEvent(o, { type: "ping", status, error });
      const d = await get(o, id);
      expect(d).toMatchObject({ status, history: [], audit: [], request: null, result: null });
      expect(d.nextRetryAt !== null).toBe(status === "pending" || status === "retrying");
      expect(d.completedAt !== null).toBe(
        status === "succeeded" || status === "failed" || status === "dead_lettered",
      );
      expect(d.reason === null).toBe(error === null);
    });

    it("more than 60 attempts and 50 audit entries: the newest, and a note", async () => {
      const o = await newOrg("long");
      const id = await addEvent(o, { status: "failed", replays: 30, error: "internal" });
      await q(
        `INSERT INTO inbound_event_attempts (organization_id, event_id, replay_no, attempt_no,
                                             finished_at, outcome)
         SELECT $1, $2, r, n, now(), 'transient_error'
           FROM generate_series(0, 30) r, generate_series(1, 2) n`,
        [o.id, id],
      );
      await raw(
        `INSERT INTO audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                   details, created_at)
         SELECT $1, $2, 'integration.event_replayed', 'inbound_event', $3,
                jsonb_build_object('replayNo', n, 'source', 'web'), now() + n * interval '1 second'
           FROM generate_series(1, 51) n`,
        [o.id, o.owner, id],
      );
      const d = await get(o, id);
      expect(d).toMatchObject({ moreHistory: true, moreAudit: true });
      expect(d.history).toHaveLength(60);
      expect(d.history[0]).toMatchObject({ replayNo: 30, attemptNo: 2 });
      expect(d.history.at(-1)).toMatchObject({ replayNo: 1, attemptNo: 1 });
      expect(d.audit).toHaveLength(50);
      expect(d.audit[0].replayNo).toBe(51);
    });

    it("deleted data, an unexpected shape, and a ping", async () => {
      const o = await newOrg("payload");
      const deleted = await get(o, await addEvent(o, { status: "failed", purged: true }));
      expect(deleted.dataDeletedAt).toBeInstanceOf(Date);
      expect(deleted.request).toEqual({ cohort: null, learner: null });
      for (const payload of [
        { type: "enrollment.requested", data: { cohortId: o.cohort } }, // the shape before Gate 0
        { cohortId: { id: o.cohort }, learnerId: [o.learner2] },
        { cohortId: "x' OR '1'='1", learnerId: 7 },
        {},
      ]) {
        const d = await get(o, await addEvent(o, { payload }));
        expect(d.request).toEqual({ cohort: null, learner: null });
        expect(d.dataDeletedAt).toBeNull();
      }
      const ping = await addEvent(o, {
        type: "ping",
        status: "succeeded",
        result: { result: "pong" },
      });
      expect(await get(o, ping)).toMatchObject({ request: null, result: "pong" });
      const odd = await addEvent(o, { status: "succeeded", result: { outcome: "something else" } });
      expect((await get(o, odd)).result).toBeNull();
    });
  });

  // ================================================================================ redaction
  it("no hidden value appears in a result or a log", async () => {
    const o = await newOrg("hidden");
    const marks = {
      reference: `REFMARK${randomUUID()}`,
      delivery: `DLVMARK-${randomUUID()}`,
      audit: `AUDITMARK${randomUUID()}`,
      result: `RESULTMARK${randomUUID()}`,
      sha: "c0de".repeat(16),
    };
    const id = await addEvent(o, {
      status: "processing",
      error: "acting_member_invalid",
      deliveryId: marks.delivery,
      sha: marks.sha,
      payload: { cohortId: o.cohort, learnerId: o.learner2, externalReference: marks.reference },
      result: { outcome: "created", enrollmentId: o.enrollment, note: marks.result },
    });
    await q("UPDATE inbound_events SET signing_secret_id = $2 WHERE id = $1", [id, o.secret]);
    await addAttempt(o, id, 0, 1, "transient_error", "acting_member_invalid");
    await q(
      `INSERT INTO audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
       VALUES ($1,$2,'integration.event_replayed','inbound_event',$3,$4::jsonb)`,
      [o.id, o.owner, id, JSON.stringify({ source: marks.audit, replayNo: marks.audit })],
    );
    const { claim_token: token } = (
      await q("SELECT claim_token FROM inbound_events WHERE id = $1", [id])
    ).rows[0];
    const emails = (
      await q("SELECT email FROM users WHERE id = ANY($1)", [[o.owner, o.admin, o.learner2]])
    ).rows.map((r) => r.email as string);

    const { result, text } = await logs.captureLogs(async () => {
      const page = await list(o);
      const detail = await get(o, id);
      for (const error of [
        await get(o, randomUUID()).catch((e: unknown) => e),
        await list(o, {}, o.learner1).catch((e: unknown) => e),
      ]) {
        expect(error).toBeInstanceOf(errors.AppError);
        logs.logger.error({ err: error }, "as a page would log it");
      }
      return { page, detail };
    });
    const hidden = [
      marks.reference,
      marks.audit,
      marks.result,
      marks.sha,
      token,
      o.secret,
      o.enrollment,
      o.clientId,
      "acting_member_invalid",
      ...emails,
    ];
    expect(hidden.every(Boolean)).toBe(true);
    for (const value of hidden) {
      expect(JSON.stringify(result)).not.toContain(value);
      expect(text).not.toContain(value);
    }
    // The delivery id is shown on the detail page only, and never logged.
    expect(result.detail.deliveryId).toBe(marks.delivery);
    expect(JSON.stringify(result.page)).not.toContain(marks.delivery);
    expect(text).not.toContain(marks.delivery);
    for (const name of [o.learner2, o.cohort]) expect(text).not.toContain(name);
    // Nothing else was added by accident.
    expect(Object.keys(result.detail).sort()).toEqual(
      [
        ...Object.keys(result.page.items[0]),
        "audit",
        "completedAt",
        "dataDeletedAt",
        "deliveryId",
        "history",
        "moreAudit",
        "moreHistory",
        "request",
        "result",
      ].sort(),
    );
  });

  // ================================================================ archive, replay, processor
  describe("archived integrations and other work at the same time", () => {
    it("events of an archived integration stay visible and are explained", async () => {
      const o = await newOrg("archived");
      const waiting = await addEvent(o);
      const held = await addEvent(o, { status: "processing" });
      await web(o, ARCHIVE, [o.id, o.integration]);
      const page = await list(o, { integration: o.integration });
      expect(page).toMatchObject({ total: 2, integrationIgnored: false });
      expect(page.integrations).toEqual([
        { id: o.integration, name: "archived HR", status: "archived" },
      ]);
      expect(await get(o, waiting)).toMatchObject({
        status: "failed",
        integration: { status: "archived" },
        reason: "The integration was archived.",
        nextRetryAt: null,
      });
      expect(await get(o, held)).toMatchObject({ status: "processing" });
    });

    it("an event left retrying by a crash is shown as it is until the processor ends it", async () => {
      const o = await newOrg("crashed");
      const id = await addEvent(o, { status: "retrying", error: "lease_expired" });
      await raw("UPDATE integrations SET status = 'archived', archived_at = now() WHERE id = $1", [
        o.integration,
      ]);
      expect(await get(o, id)).toMatchObject({
        status: "retrying",
        integration: { status: "archived" },
        reason: "Processing stopped unexpectedly.",
      });
      await beginProcessor(admin);
      await q(CLAIM);
      await q("COMMIT");
      expect(await get(o, id)).toMatchObject({
        status: "failed",
        reason: "The integration was archived.",
      });
    });

    it("never waits for an open archive: old state before its commit, new state after", async () => {
      const o = await newOrg("open-archive");
      const id = await addEvent(o);
      const other = await connect();
      await beginWeb(other, o);
      await other.query(ARCHIVE, [o.id, o.integration]);
      const [page, detail] = await withoutWaiting(Promise.all([list(o), get(o, id)]));
      expect(page.items[0]).toMatchObject({ status: "pending", integration: { status: "active" } });
      expect(detail).toMatchObject({ status: "pending", integration: { status: "active" } });
      await other.query("COMMIT");
      expect(await get(o, id)).toMatchObject({
        status: "failed",
        integration: { status: "archived" },
      });
    });

    it("never waits for an open replay or an open claim", async () => {
      const o = await newOrg("open-replay");
      const id = await addEvent(o, { status: "failed", error: "cohort_not_found" });
      const other = await connect();
      await beginWeb(other, o);
      await other.query(REPLAY, [o.id, id]);
      expect(await withoutWaiting(get(o, id))).toMatchObject({
        status: "failed",
        replayCount: 0,
        audit: [],
      });
      expect((await withoutWaiting(list(o, { status: "failed" }))).total).toBe(1);
      await other.query("COMMIT");
      expect(await get(o, id)).toMatchObject({
        status: "pending",
        replayCount: 1,
        reason: null,
        audit: [{ action: "replayed", replayNo: 1, source: "web" }],
      });

      await q(
        "UPDATE inbound_events SET next_attempt_at = now() - interval '10 years' WHERE id = $1",
        [id],
      );
      await beginProcessor(other);
      expect((await other.query(CLAIM)).rows[0].event_id).toBe(id);
      expect(await withoutWaiting(get(o, id))).toMatchObject({ status: "pending", history: [] });
      await other.query("COMMIT");
      expect(await get(o, id)).toMatchObject({
        status: "processing",
        history: [{ replayNo: 1, attemptNo: 1, outcome: null }],
      });
    });

    it("an open read holds up neither the processor, a replay nor an archive", async () => {
      const o = await newOrg("open-read");
      const id = await addEvent(o, { status: "failed", error: "internal" });
      const reader = await connect();
      await reader.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await reader.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [o.owner, o.id],
      );
      await reader.query(`SET LOCAL ROLE ${APP_ROLE}`);
      expect((await reader.query("SELECT status FROM inbound_events")).rowCount).toBe(1);
      await q("SET lock_timeout = '2s'");
      try {
        await web(o, REPLAY, [o.id, id]);
        await web(o, ARCHIVE, [o.id, o.integration]);
      } finally {
        await q("RESET lock_timeout");
        await reader.query("ROLLBACK");
      }
      expect(await get(o, id)).toMatchObject({ status: "failed", replayCount: 1 });
    });

    it("status, attempts and audit always belong together while the event changes", async () => {
      const o = await newOrg("together");
      const id = await addEvent(o, { status: "failed", error: "internal", attempts: 1 });
      await addAttempt(o, id, 0, 1, "permanent_error", "internal");
      const writer = await connect();
      const ROUNDS = 15;
      let done = false;
      const work = (async () => {
        for (let i = 0; i < ROUNDS; i++) {
          await beginWeb(writer, o);
          await writer.query(REPLAY, [o.id, id]);
          await writer.query("COMMIT");
          await beginProcessor(writer);
          const { rows } = await writer.query(CLAIM);
          await writer.query("COMMIT");
          expect(rows[0]?.event_id).toBe(id);
          await beginProcessor(writer);
          await writer.query(FAIL, [id, rows[0].claim_token, "cohort_not_found", true]);
          await writer.query("COMMIT");
        }
      })().finally(() => (done = true));

      const seen = new Set<string>();
      do {
        const d = await get(o, id);
        seen.add(d.status);
        const newest = d.history[0];
        expect(d.audit.length).toBe(d.replayCount);
        if (d.status === "pending") {
          expect(newest.replayNo).toBe(d.replayCount - 1);
          expect(newest.outcome).toBe("permanent_error");
        } else {
          expect([newest.replayNo, newest.attemptNo]).toEqual([d.replayCount, d.attempts]);
          expect(newest.outcome).toBe(d.status === "processing" ? null : "permanent_error");
        }
      } while (!done);
      await work;
      expect(seen.size).toBeGreaterThan(1); // the reads really overlapped the changes
      expect(await get(o, id)).toMatchObject({ status: "failed", replayCount: ROUNDS });
    }, 60_000);
  });

  // ================================================================================ 0057
  describe("migration 0057: the read policy", () => {
    const OLD_RULE = `organization_id = app.current_org_id()
                      AND app.has_org_role(organization_id, ${MANAGERS})`;

    it("same policy, role and command; RLS stays forced; the web role may only read", async () => {
      const { rows } = await q(
        `SELECT policyname, permissive, roles::text, cmd FROM pg_policies
          WHERE schemaname = 'public' AND tablename = 'inbound_events' ORDER BY policyname`,
      );
      expect(rows).toEqual([
        {
          policyname: "inbound_events_select",
          permissive: "PERMISSIVE",
          roles: "{credentialtrack_app}",
          cmd: "SELECT",
        },
        {
          policyname: "rls_helper_all",
          permissive: "PERMISSIVE",
          roles: "{credentialtrack_rls}",
          cmd: "ALL",
        },
      ]);
      const table = await q(
        `SELECT relrowsecurity AS rls, relforcerowsecurity AS forced,
                (SELECT array_agg(privilege_type::text ORDER BY privilege_type)
                   FROM aclexplode(relacl) WHERE grantee = 'credentialtrack_app'::regrole) AS app,
                (SELECT count(*)::int FROM aclexplode(relacl) WHERE grantee = 0) AS public
           FROM pg_class WHERE oid = 'public.inbound_events'::regclass`,
      );
      expect(table.rows).toEqual([{ rls: true, forced: true, app: ["SELECT"], public: 0 }]);
      // The function must stay STABLE, or it could not be checked once per query.
      const fn = await q(
        `SELECT provolatile, prosecdef, proowner::regrole::text AS owner FROM pg_proc
          WHERE oid = 'app.has_org_role(uuid, public.member_role[])'::regprocedure`,
      );
      expect(fn.rows).toEqual([
        { provolatile: "s", prosecdef: true, owner: "credentialtrack_rls" },
      ]);
    });

    it("everyone sees exactly what they saw before, and the role is checked once", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("rule-a");
        const b = await s.createOrg("rule-b");
        const gone = await s.createOrg("rule-suspended");
        // Two copies of the events: one with the rule before 0057, one with the rule of the
        // real table now. (Never ALTER the real table here: other test files are using it.)
        const live = (
          await s.q("SELECT qual FROM pg_policies WHERE policyname = 'inbound_events_select'")
        ).rows[0].qual as string;
        for (const [name, rule] of [
          ["rule_old", OLD_RULE],
          ["rule_new", live],
        ]) {
          await s.q(`CREATE TEMP TABLE ${name} (LIKE public.inbound_events) ON COMMIT DROP`);
          await s.q(
            `INSERT INTO ${name} SELECT * FROM public.inbound_events
                      WHERE organization_id = ANY($1)`,
            [[a.id, b.id, gone.id]],
          );
          await s.q(`GRANT SELECT ON ${name} TO ${APP_ROLE}`);
          await s.q(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`);
          await s.q(`CREATE POLICY p ON ${name} FOR SELECT TO ${APP_ROLE} USING (${rule})`);
        }
        await s.q("SET LOCAL session_replication_role = replica");
        const member = (o: Org, user: string, role: string, status = "active") =>
          s.q(
            "INSERT INTO memberships (organization_id, user_id, role, status) VALUES ($1,$2,$3,$4)",
            [o.id, user, role, status],
          );
        await member(a, b.owner, "learner"); // owner of B, learner in A
        await member(b, a.admin, "owner"); // admin of A, owner of B
        await member(a, gone.admin, "admin", "disabled");
        await member(a, gone.coordinator, "assessor");
        await s.q("UPDATE organizations SET status = 'suspended' WHERE id = $1", [gone.id]);
        await s.q("SET LOCAL session_replication_role = origin");

        const people: Record<string, string | undefined> = {
          ownerA: a.owner,
          adminAOwnerB: a.admin,
          coordinatorA: a.coordinator,
          learnerA: a.learner1,
          assessorA: gone.coordinator,
          disabledAdminA: gone.admin,
          ownerBLearnerA: b.owner,
          suspendedOwner: gone.owner,
          stranger: randomUUID(),
          nobody: undefined,
        };
        const visible: string[] = [];
        for (const [person, userId] of Object.entries(people)) {
          for (const [place, orgId] of [
            ["A", a.id],
            ["B", b.id],
            ["suspended", gone.id],
            ["none", undefined],
          ] as const) {
            const see = async (table: string) =>
              (
                await s.as(APP_ROLE, `SELECT id, organization_id FROM ${table} ORDER BY id`, [], {
                  userId,
                  orgId,
                })
              ).rows as { id: string; organization_id: string }[];
            const before = await see("rule_old");
            expect(await see("rule_new"), `${person} in ${place}`).toEqual(before);
            expect(await see("public.inbound_events"), `${person} in ${place}`).toEqual(before);
            if (before.length > 0) {
              expect(new Set(before.map((r) => r.organization_id))).toEqual(new Set([orgId]));
              visible.push(`${person} ${place} ${before.length}`);
            }
          }
        }
        expect(visible).toEqual([
          "ownerA A 2",
          "adminAOwnerB A 2",
          "adminAOwnerB B 2",
          "ownerBLearnerA B 2",
        ]);

        // A query that changes the organization while it runs never reaches another one's rows.
        for (const table of ["rule_old", "rule_new"]) {
          const { rows } = await s.as(
            APP_ROLE,
            `SELECT organization_id, set_config('app.org_id', $1, true) FROM ${table}`,
            [a.id],
            { userId: b.owner, orgId: b.id },
          );
          expect(rows.length).toBeGreaterThan(0);
          expect(rows.every((r) => r.organization_id === b.id)).toBe(true);
        }

        // How often is the role function called for one query?
        await s.q("SET LOCAL track_functions = 'all'");
        const calls = async (table: string) => {
          const count = async () =>
            Number(
              (
                await s.q(`SELECT coalesce(sum(calls), 0) AS n FROM pg_stat_xact_user_functions
                            WHERE funcname = 'has_org_role'`)
              ).rows[0].n,
            );
          const start = await count();
          await s.as(APP_ROLE, `SELECT id FROM ${table}`, [], { userId: a.owner, orgId: a.id });
          return (await count()) - start;
        };
        expect(await calls("rule_old")).toBeGreaterThan(1); // once per row
        expect(await calls("rule_new")).toBe(1);
        expect(await calls("public.inbound_events")).toBe(1);
      });
    });
  });
});
