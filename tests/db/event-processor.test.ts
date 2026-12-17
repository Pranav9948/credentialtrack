import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyProcessorError } from "@/server/integrations/processor/classify";
import {
  ProcessorRoleError,
  createPgProcessorStore,
  type ClaimedEvent,
  type ProcessorPool,
  type ProcessorStore,
} from "@/server/integrations/processor/store";
import { runEventProcessor, type ProcessorLogger } from "@/server/integrations/processor/worker";
import { APP_ROLE, INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.5: the event processor against the real test database, with COMMITTED data and
 * several connections, so locks, leases and concurrent transactions behave as in production.
 *
 * Isolation: the file holds the processor queue lock (acquireProcessorQueueLock) so no other
 * test file claims these events; every organization is suspended after its test (the claim step
 * skips suspended organizations) and deleted in afterAll. Synthetic data only.
 */
const P = INTEGRATION_ROLES.processor;

describe.skipIf(!hasTestDatabase)("Stage 13.5 event processor (real PostgreSQL)", () => {
  let admin: pg.Client;
  let releaseQueueLock: () => Promise<void>;
  const clients: pg.Client[] = [];
  const pools: pg.Pool[] = [];
  const orgs: Org[] = [];
  /** Every log line the worker wrote in this file (checked in the last test). */
  const logLines: string[] = [];
  /** Every claim token handed out in this file (must never appear in a log). */
  const tokens = new Set<string>();
  /** PostgreSQL / driver message texts produced in this file (must never be logged). */
  const pgMessages = new Set<string>();

  const log: ProcessorLogger = {
    info: (fields, message) => logLines.push(JSON.stringify({ level: "info", message, fields })),
    warn: (fields, message) => logLines.push(JSON.stringify({ level: "warn", message, fields })),
    error: (fields, message) => logLines.push(JSON.stringify({ level: "error", message, fields })),
  };

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => undefined);
    for (const p of pools) await p.end().catch(() => undefined);
    if (orgs.length > 0) {
      await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [orgs.map((o) => o.id)]);
      const people = orgs.flatMap((o) => [o.owner, o.admin, o.coordinator, o.learner1, o.learner2]);
      await admin.query("DELETE FROM users WHERE id = ANY($1)", [people]);
    }
    await admin?.end();
    await releaseQueueLock?.();
  });

  // ------------------------------------------------------------------------------ helpers
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

  /** A committed organization fixture; its two fixture events are parked (not due). */
  async function newOrg(label: string): Promise<Org> {
    await q("BEGIN");
    try {
      const o = await new Session(admin).createOrg(label);
      await q(
        "UPDATE inbound_events SET next_attempt_at = now() + interval '1 day' WHERE organization_id = $1",
        [o.id],
      );
      await q("COMMIT");
      orgs.push(o);
      return o;
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  /** Suspended organizations are never claimed: keeps one test's events out of the next. */
  const retire = (o: Org) =>
    q("UPDATE organizations SET status = 'suspended' WHERE id = $1", [o.id]);
  const setOrgStatus = (o: Org, status: "active" | "suspended") =>
    q("UPDATE organizations SET status = $2 WHERE id = $1", [o.id, status]);

  async function addEvent(o: Org, type: string, payload: unknown): Promise<string> {
    const id = randomUUID();
    await q(
      `INSERT INTO inbound_events (id, organization_id, integration_id, delivery_id, event_type,
                                   payload, payload_sha256, next_attempt_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, now() + interval '1 day')`,
      [id, o.id, o.integration, `dlv-${id}`, type, JSON.stringify(payload), "e".repeat(64)],
    );
    return id;
  }

  /** Due long ago, so claim_events(1) picks it before anything else. */
  const makeDue = (id: string) =>
    q("UPDATE inbound_events SET next_attempt_at = now() - interval '10 years' WHERE id = $1", [
      id,
    ]);

  async function setLease(id: string, seconds: number): Promise<Date> {
    const { rows } = await q(
      `UPDATE inbound_events SET lease_expires_at = clock_timestamp() + make_interval(secs => $2)
        WHERE id = $1 RETURNING lease_expires_at`,
      [id, seconds],
    );
    return rows[0].lease_expires_at as Date;
  }

  async function event(id: string) {
    const { rows } = await q(
      `SELECT status::text, claim_token, attempts, last_error_code, replay_count,
              lease_expires_at, next_attempt_at, result_ref
         FROM inbound_events WHERE id = $1`,
      [id],
    );
    return rows[0];
  }

  async function attempts(id: string) {
    const { rows } = await q(
      `SELECT replay_no, attempt_no, outcome, error_code, finished_at IS NOT NULL AS finished
         FROM inbound_event_attempts WHERE event_id = $1 ORDER BY replay_no, attempt_no`,
      [id],
    );
    return rows;
  }

  async function enrollments(o: Org, learner: string, cohort = o.cohort): Promise<number> {
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM enrollments
        WHERE organization_id = $1 AND cohort_id = $2 AND user_id = $3`,
      [o.id, cohort, learner],
    );
    return rows[0].n;
  }

  async function enrollmentAudits(o: Org) {
    const { rows } = await q(
      `SELECT actor_user_id, details FROM audit_events
        WHERE organization_id = $1 AND action = 'enrollment.created' ORDER BY created_at`,
      [o.id],
    );
    return rows;
  }

  /** A connection acting as the processor role (NOLOGIN locally: admin + SET ROLE). */
  async function processorClient(): Promise<pg.Client> {
    const c = new pg.Client({ connectionString: TEST_DB.admin });
    await c.connect();
    await c.query(`SET ROLE ${P}`);
    clients.push(c);
    return c;
  }

  function pool(role: string | null = P): ProcessorPool {
    const p = new pg.Pool({ connectionString: TEST_DB.admin, max: 2 });
    p.on("error", () => undefined);
    if (role) p.on("connect", (c) => void c.query(`SET ROLE ${role}`).catch(() => undefined));
    pools.push(p);
    return p as unknown as ProcessorPool;
  }

  /** The real store; records claim tokens and PostgreSQL messages for the log check. */
  function recording(store: ProcessorStore): ProcessorStore {
    const note = (error: unknown) => {
      const m = (error as { message?: unknown })?.message;
      if (typeof m === "string" && m.includes(" ")) pgMessages.add(m); // not our code words
      throw error;
    };
    return {
      claimOne: async () => {
        const e = await store.claimOne();
        if (e) tokens.add(e.claimToken);
        return e;
      },
      process: (e) => store.process(e).catch(note),
      fail: (e, code, permanent) => store.fail(e, code, permanent).catch(note),
    };
  }

  let sharedStore: ProcessorStore | undefined;
  const realStore = () => (sharedStore ??= recording(createPgProcessorStore(pool())));

  const runOnce = (store: ProcessorStore = realStore()) =>
    runEventProcessor({ store, log }, { maxEvents: 1 });

  async function claim(c: pg.Client): Promise<ClaimedEvent[]> {
    const { rows } = await c.query("SELECT * FROM app.processor_claim_events(1)");
    for (const r of rows) tokens.add(r.claim_token);
    return rows.map((r) => ({
      eventId: r.event_id,
      claimToken: r.claim_token,
      eventType: r.event_type,
    }));
  }

  async function pidOf(c: pg.Client): Promise<number> {
    return (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  }

  /** Waits until backend `pid` is blocked on a lock (proves the wait really happens). */
  async function waitForLockWait(pid: number): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const { rows } = await q("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [
        pid,
      ]);
      if (rows[0]?.wait_event_type === "Lock") return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`backend ${pid} never waited for a lock`);
  }

  async function waitUntilPast(t: Date): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const { rows } = await q("SELECT clock_timestamp() > $1 AS past", [t]);
      if (rows[0].past) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the lease never expired");
  }

  /** Settles a pending query: the error (code, message) or null on success. */
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: { code?: string; message: string }) => {
        if (e.message.includes(" ")) pgMessages.add(e.message); // human text, not a code word
        return { code: e.code, message: e.message };
      },
    );

  // ===================================================================== lease validation
  describe("lease validation on the real clock (0054)", () => {
    it("1. a worker that began before expiry, waited for the row lock and got it after expiry is refused", async () => {
      const o = await newOrg("lease1");
      const A = await processorClient();
      const B = await processorClient();
      await makeDue(o.eventEnroll);
      const [claimed] = await claim(B);
      expect(claimed.eventId).toBe(o.eventEnroll);
      const lease = await setLease(o.eventEnroll, 2);

      // Something else holds the event row lock (a blocker transaction).
      const blocker = new pg.Client({ connectionString: TEST_DB.admin });
      await blocker.connect();
      clients.push(blocker);
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM inbound_events WHERE id = $1 FOR UPDATE", [o.eventEnroll]);

      const pidA = await pidOf(A);
      // 1. Worker A begins its transaction BEFORE the lease expires ...
      await A.query("BEGIN");
      const started = (await A.query("SELECT now() AS t")).rows[0].t as Date;
      expect(started.getTime()).toBeLessThan(lease.getTime());
      // 2. ... and waits for the event row lock.
      const pending = outcome(
        A.query("SELECT app.processor_process_event($1, $2)", [
          claimed.eventId,
          claimed.claimToken,
        ]),
      );
      await waitForLockWait(pidA);
      // 3. The lease expires while A waits.
      await waitUntilPast(lease);
      // 4. The lock is released; the token is unchanged (nobody reclaimed the event).
      await blocker.query("ROLLBACK");
      // 5/6. A resumes and must be refused: now() (its transaction start) is before the lease
      // end, but the check reads clock_timestamp() after the lock was granted.
      expect(await pending).toEqual({ code: "42501", message: "claim_invalid" });
      await A.query("ROLLBACK");

      const row = await event(o.eventEnroll);
      expect(row).toMatchObject({ status: "processing", claim_token: claimed.claimToken });
      expect(row.lease_expires_at).toEqual(lease);
      expect(await attempts(o.eventEnroll)).toEqual([
        { replay_no: 0, attempt_no: 1, outcome: null, error_code: null, finished: false },
      ]);
      expect(await enrollments(o, o.learner2)).toBe(0);
      expect(await enrollmentAudits(o)).toEqual([]);
      // The fail call with the same (expired) claim is refused too.
      expect(
        await outcome(
          A.query("SELECT * FROM app.processor_fail_event($1, $2, 'internal', false)", [
            claimed.eventId,
            claimed.claimToken,
          ]),
        ),
      ).toEqual({ code: "42501", message: "claim_invalid" });
      await retire(o);
    }, 30_000);

    it("2. a takeover while the old worker waits: the old worker is refused and cannot touch the new claim", async () => {
      const o = await newOrg("lease2");
      const A = await processorClient();
      const B = await processorClient();
      await makeDue(o.eventEnroll);
      const [old] = await claim(B);
      expect(old.eventId).toBe(o.eventEnroll);
      const lease = await setLease(o.eventEnroll, 2);

      const pidA = await pidOf(A);
      // 1. Worker A begins before expiry.
      await A.query("BEGIN");
      const started = (await A.query("SELECT now() AS t")).rows[0].t as Date;
      expect(started.getTime()).toBeLessThan(lease.getTime());
      // The lease expires.
      await waitUntilPast(lease);
      // Worker B reclaims the event (expired-lease step + new claim) and holds the row lock.
      await B.query("BEGIN");
      const [taken] = await claim(B);
      expect(taken.eventId).toBe(o.eventEnroll);
      expect(taken.claimToken).not.toBe(old.claimToken);
      // 2. A asks for the row lock with its old token and waits behind B.
      const pending = outcome(
        A.query("SELECT app.processor_process_event($1, $2)", [old.eventId, old.claimToken]),
      );
      await waitForLockWait(pidA);
      await B.query("COMMIT");
      // A resumes and is refused: no business effect.
      expect(await pending).toEqual({ code: "42501", message: "claim_invalid" });
      await A.query("ROLLBACK");
      expect(await enrollments(o, o.learner2)).toBe(0);

      // The old worker cannot record a failure over the new claim (safeguard 8), neither
      // directly nor through the store; the worker classifies it as "claim lost".
      expect(
        await outcome(
          A.query("SELECT * FROM app.processor_fail_event($1, $2, 'internal', true)", [
            old.eventId,
            old.claimToken,
          ]),
        ),
      ).toEqual({ code: "42501", message: "claim_invalid" });
      const store = realStore();
      const lateProcess = await store.process(old).then(
        () => null,
        (e: unknown) => classifyProcessorError(e),
      );
      expect(lateProcess).toEqual({ kind: "claim_lost", code: "claim_invalid", sqlstate: "42501" });
      const lateFail = await store.fail(old, "internal", false).then(
        () => null,
        (e: unknown) => classifyProcessorError(e),
      );
      expect(lateFail?.kind).toBe("claim_lost");

      // The new claim is untouched ...
      expect(await event(o.eventEnroll)).toMatchObject({
        status: "processing",
        claim_token: taken.claimToken,
        attempts: 2,
      });
      expect(await attempts(o.eventEnroll)).toEqual([
        {
          replay_no: 0,
          attempt_no: 1,
          outcome: "lease_expired",
          error_code: "lease_expired",
          finished: true,
        },
        { replay_no: 0, attempt_no: 2, outcome: null, error_code: null, finished: false },
      ]);
      // ... and the new owner completes normally: exactly one enrollment.
      expect(await store.process(taken)).toEqual({ outcome: "created" });
      expect(await enrollments(o, o.learner2)).toBe(1);
      expect(await event(o.eventEnroll)).toMatchObject({ status: "succeeded", claim_token: null });
      await retire(o);
    }, 30_000);

    it("3. a worker that got the lock before expiry finishes safely although the lease runs out", async () => {
      const o = await newOrg("lease3");
      const A = await processorClient();
      const B = await processorClient();
      await makeDue(o.eventEnroll);
      const [claimed] = await claim(B);
      const lease = await setLease(o.eventEnroll, 2);

      await A.query("BEGIN");
      const done = await A.query("SELECT app.processor_process_event($1, $2) AS r", [
        claimed.eventId,
        claimed.claimToken,
      ]);
      expect(done.rows[0].r).toMatchObject({ outcome: "created" });
      // The lease expires while A still holds the row lock (transaction open).
      await waitUntilPast(lease);
      // Another worker's claim skips the locked row at once (SKIP LOCKED): no takeover.
      const t0 = Date.now();
      expect(await claim(B)).toEqual([]);
      expect(Date.now() - t0).toBeLessThan(2_000);
      await A.query("COMMIT");

      const row = await event(o.eventEnroll);
      expect(row).toMatchObject({ status: "succeeded", claim_token: null, attempts: 1 });
      expect(await attempts(o.eventEnroll)).toEqual([
        { replay_no: 0, attempt_no: 1, outcome: "succeeded", error_code: null, finished: true },
      ]);
      expect(await enrollments(o, o.learner2)).toBe(1);
      expect(await enrollmentAudits(o)).toEqual([
        {
          actor_user_id: o.owner,
          details: {
            cohortId: o.cohort,
            userId: o.learner2,
            integrationId: o.integration,
            source: "webhook",
            eventId: o.eventEnroll,
          },
        },
      ]);
      // Later claims do not see it either.
      expect(await claim(B)).toEqual([]);
      await retire(o);
    }, 30_000);
  });

  // ============================================================== claiming and idempotency
  describe("claiming and idempotency", () => {
    it("two workers claiming at the same time never get the same event", async () => {
      const o = await newOrg("claim");
      const A = await processorClient();
      const B = await processorClient();
      await makeDue(o.eventPing);
      await A.query("BEGIN");
      await B.query("BEGIN");
      const a = await claim(A); // holds the row lock until COMMIT
      const b = await claim(B); // SKIP LOCKED: does not wait, does not get it
      expect(a.map((e) => e.eventId)).toEqual([o.eventPing]);
      expect(b).toEqual([]);
      await A.query("COMMIT");
      await B.query("COMMIT");

      // Two due events, two parallel claims: two different events.
      const e1 = await addEvent(o, "ping", {});
      const e2 = await addEvent(o, "ping", {});
      await makeDue(e1);
      await makeDue(e2);
      await A.query("BEGIN");
      await B.query("BEGIN");
      const [x, y] = await Promise.all([claim(A), claim(B)]);
      await A.query("COMMIT");
      await B.query("COMMIT");
      expect([...x, ...y].map((e) => e.eventId).sort()).toEqual([e1, e2].sort());
      for (const id of [o.eventPing, e1, e2]) expect((await event(id)).attempts).toBe(1);
      await retire(o);
    }, 30_000);

    it("two workers on the same business change: one created, one already_enrolled, one audit", async () => {
      const o = await newOrg("same");
      const payload = { cohortId: o.cohort, learnerId: o.learner2 };
      const e1 = await addEvent(o, "enrollment.requested", payload);
      const e2 = await addEvent(o, "enrollment.requested", payload);
      await makeDue(e1);
      await makeDue(e2);
      const C = await processorClient();
      const [c1] = await claim(C);
      const [c2] = await claim(C);
      expect([c1.eventId, c2.eventId].sort()).toEqual([e1, e2].sort());

      const A = await processorClient();
      const B = await processorClient();
      const pidB = await pidOf(B);
      await A.query("BEGIN");
      await B.query("BEGIN");
      const first = await A.query("SELECT app.processor_process_event($1, $2) AS r", [
        c1.eventId,
        c1.claimToken,
      ]);
      expect(first.rows[0].r.outcome).toBe("created");
      // B inserts the same enrollment and waits on A's uncommitted unique-index entry.
      const second = B.query("SELECT app.processor_process_event($1, $2) AS r", [
        c2.eventId,
        c2.claimToken,
      ]);
      await waitForLockWait(pidB);
      await A.query("COMMIT");
      expect((await second).rows[0].r).toEqual({
        enrollmentId: first.rows[0].r.enrollmentId,
        outcome: "already_enrolled",
      });
      await B.query("COMMIT");

      expect(await enrollments(o, o.learner2)).toBe(1);
      expect(await enrollmentAudits(o)).toHaveLength(1);
      expect((await event(e1)).status).toBe("succeeded");
      expect((await event(e2)).status).toBe("succeeded");
      await retire(o);
    }, 30_000);

    it("the handler and the completion are one transaction; nothing repeats after success", async () => {
      const o = await newOrg("atomic");
      const A = await processorClient();
      await makeDue(o.eventEnroll);
      const [c] = await claim(A);

      // Rolled back after the call: neither the enrollment nor "succeeded" survives.
      await A.query("BEGIN");
      await A.query("SELECT app.processor_process_event($1, $2)", [c.eventId, c.claimToken]);
      // Not visible to anyone else before COMMIT.
      expect((await event(c.eventId)).status).toBe("processing");
      expect(await enrollments(o, o.learner2)).toBe(0);
      await A.query("ROLLBACK");
      expect(await event(c.eventId)).toMatchObject({
        status: "processing",
        claim_token: c.claimToken,
      });
      expect(await enrollments(o, o.learner2)).toBe(0);

      // Committed: both together.
      const store = realStore();
      expect(await store.process(c)).toEqual({ outcome: "created" });
      expect(await event(c.eventId)).toMatchObject({
        status: "succeeded",
        result_ref: { outcome: "created" },
      });
      // A retry after the successful commit (e.g. the answer was lost) changes nothing.
      expect(classifyProcessorError(await store.process(c).catch((e: unknown) => e)).kind).toBe(
        "claim_lost",
      );
      expect(
        classifyProcessorError(await store.fail(c, "internal", false).catch((e: unknown) => e))
          .kind,
      ).toBe("claim_lost");
      await makeDue(c.eventId);
      expect(await claim(A)).toEqual([]);
      expect((await event(c.eventId)).status).toBe("succeeded");
      expect(await enrollments(o, o.learner2)).toBe(1);
      expect(await enrollmentAudits(o)).toHaveLength(1);
      await retire(o);
    }, 30_000);

    it("the completion refuses when its attempt row is missing (completion_mismatch); nothing is kept", async () => {
      const o = await newOrg("mismatch");
      const A = await processorClient();
      await makeDue(o.eventEnroll);
      const [c] = await claim(A);
      await q("DELETE FROM inbound_event_attempts WHERE event_id = $1", [c.eventId]);
      expect(
        await outcome(
          A.query("SELECT app.processor_process_event($1, $2)", [c.eventId, c.claimToken]),
        ),
      ).toEqual({ code: "XX000", message: "completion_mismatch" });
      expect(await enrollments(o, o.learner2)).toBe(0);
      expect((await event(c.eventId)).status).toBe("processing");
      await retire(o);
    });
  });

  // ================================================================ authorization re-check
  describe("authorization is re-checked when the event is processed", () => {
    /** A store that runs `hook` right after each claim (state changes between T1 and T2). */
    function afterClaim(hook: () => Promise<unknown>): ProcessorStore {
      const store = realStore();
      return {
        ...store,
        claimOne: async () => {
          const e = await store.claimOne();
          if (e) await hook();
          return e;
        },
      };
    }

    it("organization suspended: the event waits unclaimed; suspended after the claim -> retried; processed after reactivation", async () => {
      const o = await newOrg("orgsusp");
      await setOrgStatus(o, "suspended");
      await makeDue(o.eventPing);
      expect((await runOnce()).claimed).toBe(0);
      expect(await event(o.eventPing)).toMatchObject({ status: "pending", attempts: 0 });

      await setOrgStatus(o, "active");
      const s = await runOnce(afterClaim(() => setOrgStatus(o, "suspended")));
      expect(s).toMatchObject({ claimed: 1, retrying: 1 });
      expect(await event(o.eventPing)).toMatchObject({
        status: "retrying",
        attempts: 1,
        last_error_code: "organization_inactive",
      });
      await makeDue(o.eventPing);
      expect((await runOnce()).claimed).toBe(0); // still suspended: no attempt used
      expect((await event(o.eventPing)).attempts).toBe(1);

      await setOrgStatus(o, "active");
      expect(await runOnce()).toMatchObject({ claimed: 1, succeeded: 1 });
      expect(await event(o.eventPing)).toMatchObject({ status: "succeeded", attempts: 2 });
      await retire(o);
    });

    it("integration disabled: waits unclaimed; disabled after the claim -> retried; archived -> failed", async () => {
      const o = await newOrg("intdis");
      const disable = () =>
        q("UPDATE integrations SET status = 'disabled', disabled_at = now() WHERE id = $1", [
          o.integration,
        ]);
      const enable = () =>
        q("UPDATE integrations SET status = 'active', disabled_at = NULL WHERE id = $1", [
          o.integration,
        ]);
      await disable();
      await makeDue(o.eventPing);
      expect((await runOnce()).claimed).toBe(0);
      expect(await event(o.eventPing)).toMatchObject({ status: "pending", attempts: 0 });

      await enable();
      expect(await runOnce(afterClaim(disable))).toMatchObject({ claimed: 1, retrying: 1 });
      expect(await event(o.eventPing)).toMatchObject({
        status: "retrying",
        last_error_code: "integration_inactive",
      });
      await enable();
      await makeDue(o.eventPing);
      expect(await runOnce()).toMatchObject({ succeeded: 1 });

      // Archived after the claim: permanent, never retried.
      await makeDue(o.eventEnroll);
      const archive = () =>
        q("UPDATE integrations SET status = 'archived', archived_at = now() WHERE id = $1", [
          o.integration,
        ]);
      expect(await runOnce(afterClaim(archive))).toMatchObject({ claimed: 1, failed: 1 });
      expect(await event(o.eventEnroll)).toMatchObject({
        status: "failed",
        last_error_code: "integration_archived",
      });
      expect(await enrollments(o, o.learner2)).toBe(0);
      await retire(o);
    });

    it("acting member loses permission: retried, dead-lettered after 6 attempts; replay after reassignment succeeds once", async () => {
      const o = await newOrg("acting");
      // The Admin acts for the integration; then the Admin is disabled. Only possible by
      // bypassing the membership guard (a manual repair); test-only. The bypass is SET LOCAL:
      // it exists only inside this transaction and on this connection, and ends with COMMIT or
      // ROLLBACK. (ALTER TABLE ... DISABLE TRIGGER would switch the guard off for every test
      // file running in parallel.) The change itself is committed: the worker uses its own
      // connections. It only touches this test's organization, deleted in afterAll.
      await q("UPDATE integrations SET acting_user_id = $2 WHERE id = $1", [
        o.integration,
        o.admin,
      ]);
      await q("BEGIN");
      try {
        await q("SET LOCAL session_replication_role = replica");
        const disabled = await q(
          "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
          [o.id, o.admin],
        );
        expect(disabled.rowCount).toBe(1);
        await q("COMMIT");
      } catch (error) {
        await q("ROLLBACK");
        throw error;
      }
      // The guard is back for this connection too.
      expect((await q("SHOW session_replication_role")).rows[0].session_replication_role).toBe(
        "origin",
      );
      expect(
        await outcome(
          q(
            "UPDATE memberships SET role = 'coordinator' WHERE organization_id = $1 AND user_id = $2",
            [o.id, o.admin],
          ),
        ),
      ).toEqual({
        code: "23514",
        message: "This member acts for an integration: reassign the integration first",
      });

      const delaysSeen: string[] = [];
      for (let n = 1; n <= 6; n++) {
        await makeDue(o.eventEnroll);
        const s = await runOnce();
        expect(s.claimed, `attempt ${n}`).toBe(1);
        const row = await event(o.eventEnroll);
        expect(row.attempts).toBe(n);
        expect(row.last_error_code).toBe("acting_member_invalid");
        delaysSeen.push(row.status);
      }
      expect(delaysSeen).toEqual([...Array(5).fill("retrying"), "dead_lettered"]);
      // Dead letter is final: never claimed again, even when "due".
      await makeDue(o.eventEnroll);
      expect((await runOnce()).claimed).toBe(0);
      const dl = await q(
        `SELECT actor_user_id, details FROM audit_events
          WHERE action = 'integration.event_dead_lettered' AND target_id = $1`,
        [o.eventEnroll],
      );
      expect(dl.rows).toEqual([
        {
          actor_user_id: null,
          details: { integrationId: o.integration, errorCode: "acting_member_invalid" },
        },
      ]);
      expect(await enrollments(o, o.learner2)).toBe(0);

      // Reassign to the (valid) Owner, then replay from the web as that Owner.
      await q("UPDATE integrations SET acting_user_id = $2 WHERE id = $1", [
        o.integration,
        o.owner,
      ]);
      const replay = async () => {
        await q("BEGIN");
        try {
          await q(
            "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
            [o.owner, o.id],
          );
          await q(`SET LOCAL ROLE ${APP_ROLE}`);
          const r = await q("SELECT app.integration_admin_replay($1, $2) AS r", [
            o.id,
            o.eventEnroll,
          ]);
          await q("COMMIT");
          return r.rows[0].r;
        } catch (error) {
          await q("ROLLBACK");
          return { code: (error as { code?: string }).code, message: (error as Error).message };
        }
      };
      expect(await replay()).toBe("pending");
      expect(await event(o.eventEnroll)).toMatchObject({
        status: "pending",
        attempts: 0,
        replay_count: 1,
      });
      await makeDue(o.eventEnroll);
      expect(await runOnce()).toMatchObject({ succeeded: 1 });
      expect(await enrollments(o, o.learner2)).toBe(1);
      const [audit] = await enrollmentAudits(o);
      expect(audit.actor_user_id).toBe(o.owner);
      expect(audit.details.eventId).toBe(o.eventEnroll);
      // History is kept: 6 failed attempts of series 0, 1 successful attempt of series 1.
      const history = await attempts(o.eventEnroll);
      expect(history).toHaveLength(7);
      expect(history.at(-1)).toMatchObject({ replay_no: 1, attempt_no: 1, outcome: "succeeded" });
      // A succeeded event cannot be replayed (no second enrollment).
      expect(await replay()).toEqual({ code: "23514", message: "event_not_replayable" });

      // Replay limit (100) and purged payloads are refused.
      await q(
        `UPDATE inbound_events SET status = 'dead_lettered', replay_count = 100, attempts = 1,
                completed_at = now() WHERE id = $1`,
        [o.eventEnroll],
      );
      expect(await replay()).toEqual({ code: "23514", message: "event_replay_limit" });
      await q(
        "UPDATE inbound_events SET replay_count = 5, payload = NULL, payload_purged_at = now() WHERE id = $1",
        [o.eventEnroll],
      );
      expect(await replay()).toEqual({ code: "23514", message: "event_payload_purged" });
      expect(await enrollments(o, o.learner2)).toBe(1);
      await retire(o);
    }, 60_000);

    it("scope removed after ingest: permanent, no retry", async () => {
      const o = await newOrg("scope");
      await q("UPDATE integrations SET scopes = '{events.read}' WHERE id = $1", [o.integration]);
      await makeDue(o.eventEnroll);
      expect(await runOnce()).toMatchObject({ claimed: 1, failed: 1 });
      expect(await event(o.eventEnroll)).toMatchObject({
        status: "failed",
        attempts: 1,
        last_error_code: "scope_not_allowed",
      });
      await retire(o);
    });
  });

  // ============================================================================= failures
  describe("failure classification and the retry schedule", () => {
    it("malformed payloads and business rules fail permanently after one attempt and are never claimed again", async () => {
      const o = await newOrg("malformed");
      const marker = `PAYLOAD-MARKER-${randomUUID()}`;
      const bad = await addEvent(o, "enrollment.requested", {
        cohortId: marker,
        learnerId: o.learner2,
      });
      const closed = await addEvent(o, "enrollment.requested", {
        cohortId: o.closedCohort,
        learnerId: o.learner2,
      });
      const expected = [
        [bad, "invalid_payload"],
        [closed, "business_rule"],
      ] as const;
      for (const [id, code] of expected) {
        await makeDue(id);
        expect(await runOnce()).toMatchObject({ claimed: 1, failed: 1 });
        expect(await event(id)).toMatchObject({
          status: "failed",
          attempts: 1,
          last_error_code: code,
        });
        await makeDue(id);
        expect((await runOnce()).claimed).toBe(0);
        expect((await event(id)).attempts).toBe(1);
      }
      pgMessages.add(marker);
      pgMessages.add("This cohort is not open for new enrollments");
      expect(await enrollments(o, o.learner2, o.closedCohort)).toBe(0);
      await retire(o);
    });

    it("an unknown event type cannot even be stored (the worker refuses one without calling the database)", async () => {
      const o = await newOrg("unknown");
      const refused = await outcome(addEvent(o, "learner.deleted", {}));
      expect(refused?.code).toBe("23514");
      await retire(o);
    });

    it("transient database errors follow the schedule (1 m, 5 m, 15 m, 1 h, 4 h, +-20 %) and dead-letter after 6", async () => {
      const o = await newOrg("transient");
      const real = realStore();
      const flaky: ProcessorStore = {
        ...real,
        process: async () => {
          pgMessages.add("could not serialize access due to concurrent update");
          throw Object.assign(new Error("could not serialize access due to concurrent update"), {
            code: "40001",
          });
        },
      };
      const bases = [60, 300, 900, 3600, 14400];
      for (let n = 1; n <= 6; n++) {
        await makeDue(o.eventPing);
        const s = await runOnce(flaky);
        const { rows } = await q(
          `SELECT status::text,
                  extract(epoch FROM next_attempt_at - clock_timestamp())::float8 AS delay
             FROM inbound_events WHERE id = $1`,
          [o.eventPing],
        );
        if (n < 6) {
          expect(s.retrying, `attempt ${n}`).toBe(1);
          expect(rows[0].status).toBe("retrying");
          expect(rows[0].delay).toBeGreaterThanOrEqual(bases[n - 1] * 0.8 - 5);
          expect(rows[0].delay).toBeLessThanOrEqual(bases[n - 1] * 1.2);
        } else {
          expect(s.deadLettered).toBe(1);
          expect(rows[0].status).toBe("dead_lettered");
        }
      }
      const history = await attempts(o.eventPing);
      expect(history.map((a) => a.error_code)).toEqual(Array(6).fill("db_serialization"));
      expect(history.every((a) => a.outcome === "transient_error")).toBe(true);
      await retire(o);
    }, 30_000);

    it("a real lock timeout (5 s) is retryable", async () => {
      const o = await newOrg("locktimeout");
      const holder = new pg.Client({ connectionString: TEST_DB.admin });
      await holder.connect();
      clients.push(holder);
      await holder.query("BEGIN");
      // The guard reads the integration FOR SHARE; an exclusive lock makes it wait.
      await holder.query("SELECT 1 FROM integrations WHERE id = $1 FOR UPDATE", [o.integration]);
      await makeDue(o.eventPing);
      try {
        expect(await runOnce()).toMatchObject({ claimed: 1, retrying: 1 });
      } finally {
        await holder.query("ROLLBACK");
      }
      expect(await event(o.eventPing)).toMatchObject({
        status: "retrying",
        last_error_code: "lock_timeout",
      });
      pgMessages.add("canceling statement due to lock timeout");
      await retire(o);
    }, 30_000);
  });

  // =================================================================== isolation and roles
  describe("tenant isolation and the processor role", () => {
    it("another integration's event cannot be processed with this claim, and a payload naming another organization enrolls nobody", async () => {
      const a = await newOrg("isoa");
      const b = await newOrg("isob");
      const C = await processorClient();
      await makeDue(a.eventPing);
      const [ca] = await claim(C);
      await makeDue(b.eventPing);
      const [cb] = await claim(C);
      expect(ca.eventId).toBe(a.eventPing);
      expect(cb.eventId).toBe(b.eventPing);
      // B's event with A's token: refused, for process and fail.
      for (const sql of [
        "SELECT app.processor_process_event($1, $2)",
        "SELECT * FROM app.processor_fail_event($1, $2, 'internal', true)",
      ]) {
        expect(await outcome(C.query(sql, [cb.eventId, ca.claimToken]))).toEqual({
          code: "42501",
          message: "claim_invalid",
        });
      }
      expect((await event(b.eventPing)).status).toBe("processing");

      // A's event whose payload names B's cohort and learner.
      const crossing = await addEvent(a, "enrollment.requested", {
        cohortId: b.cohort,
        learnerId: b.learner2,
      });
      await makeDue(crossing);
      expect(await runOnce()).toMatchObject({ claimed: 1, failed: 1 });
      expect(await event(crossing)).toMatchObject({
        status: "failed",
        last_error_code: "cohort_not_found",
      });
      expect(await enrollments(b, b.learner2)).toBe(0);
      await retire(a);
      await retire(b);
    });

    it("the processor role reads no table and executes exactly its 4 functions", async () => {
      const C = await processorClient();
      for (const table of [
        "inbound_events",
        "inbound_event_attempts",
        "enrollments",
        "audit_events",
        "integrations",
        "memberships",
        "organizations",
      ]) {
        expect((await outcome(C.query(`SELECT 1 FROM public.${table} LIMIT 1`)))?.code, table).toBe(
          "42501",
        );
      }
      for (const call of [
        "SELECT app.processor_run_ping(NULL::public.inbound_events)",
        "SELECT app.processor_run_enrollment(NULL::public.inbound_events)",
        "SELECT app.processor_claimed_event(NULL::uuid, NULL::uuid)",
        "SELECT * FROM app.integration_enroll_core(NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::uuid)",
        "SELECT * FROM app.ingest_resolve_integration(NULL::text)",
        "SELECT * FROM app.api_me()",
        "SELECT app.integration_archive(NULL::uuid, NULL::uuid)",
      ]) {
        expect((await outcome(C.query(call)))?.code, call).toBe("42501");
      }
      const { rows } = await q(
        `SELECT p.oid::regprocedure::text AS sig FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN ('app', 'public', 'drizzle')
            AND has_function_privilege($1, p.oid, 'EXECUTE')
            AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
                             AND d.objid = p.oid AND d.deptype = 'e')
          ORDER BY 1`,
        [P],
      );
      expect(rows.map((r) => r.sig)).toEqual([
        "app.processor_claim_events(integer)",
        "app.processor_fail_event(uuid,uuid,text,boolean)",
        "app.processor_process_event(uuid,uuid)",
        "app.processor_retention_cleanup()",
      ]);
    });

    it("no other role can call processor_process_event or the internal handlers", async () => {
      const others = [
        APP_ROLE,
        INTEGRATION_ROLES.ingest,
        INTEGRATION_ROLES.api,
        "credentialtrack_owner",
      ];
      for (const role of others) {
        for (const call of [
          "SELECT app.processor_process_event(NULL::uuid, NULL::uuid)",
          "SELECT app.processor_run_ping(NULL::public.inbound_events)",
          "SELECT app.processor_run_enrollment(NULL::public.inbound_events)",
        ]) {
          await q("BEGIN");
          try {
            await q(`SET LOCAL ROLE ${role}`);
            expect((await outcome(q(call)))?.code, `${role}: ${call}`).toBe("42501");
          } finally {
            await q("ROLLBACK");
          }
        }
      }
      // The processor role itself cannot call the internal handlers either.
      const { rows } = await q(
        `SELECT has_function_privilege($1, 'app.processor_run_ping(public.inbound_events)', 'EXECUTE') AS ping,
                has_function_privilege($1, 'app.processor_run_enrollment(public.inbound_events)', 'EXECUTE') AS enroll`,
        [P],
      );
      expect(rows[0]).toEqual({ ping: false, enroll: false });
    });

    it("the store refuses any connection that is not the processor role", async () => {
      for (const role of [null, APP_ROLE, INTEGRATION_ROLES.api]) {
        const store = createPgProcessorStore(pool(role));
        await expect(store.claimOne(), String(role)).rejects.toBeInstanceOf(ProcessorRoleError);
        await expect(
          runEventProcessor({ store, log }, { maxEvents: 1 }),
          String(role),
        ).rejects.toBeInstanceOf(ProcessorRoleError);
      }
    });
  });

  // ====================================================================== broken connection
  describe("a database connection that breaks while an event is processed", () => {
    /** Starts one run, waits until it is blocked on the event row, and gives its backend id. */
    async function blockedRun(o: Org) {
      await makeDue(o.eventEnroll);
      const store = createPgProcessorStore(pool());
      const claimed = (await store.claimOne())!;
      tokens.add(claimed.claimToken);
      expect(claimed.eventId).toBe(o.eventEnroll);
      const blocker = new pg.Client({ connectionString: TEST_DB.admin });
      await blocker.connect();
      clients.push(blocker);
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM inbound_events WHERE id = $1 FOR UPDATE", [o.eventEnroll]);
      // The event is already claimed: hand it to the worker as its next event.
      let next: ClaimedEvent | null = claimed;
      const handed: ProcessorStore = {
        claimOne: async () => {
          const e = next;
          next = null;
          return e;
        },
        process: (e) => store.process(e),
        fail: (e, code, permanent) => store.fail(e, code, permanent),
      };
      const running = runEventProcessor({ store: handed, log }, { maxEvents: 1 });
      const blockerPid = await pidOf(blocker);
      let pid: number | undefined;
      for (let i = 0; i < 200 && pid === undefined; i++) {
        const { rows } = await q(
          "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [blockerPid],
        );
        pid = rows[0]?.pid;
        if (pid === undefined) await new Promise((r) => setTimeout(r, 20));
      }
      if (pid === undefined) {
        await blocker.query("ROLLBACK");
        throw new Error("the run never waited for the event");
      }
      return { running, blocker, pid };
    }

    it("the run survives, the failure is recorded, and the retry enrolls exactly once", async () => {
      const o = await newOrg("broken");
      const { running, blocker, pid } = await blockedRun(o);
      const ended = async () =>
        (await q("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rowCount === 0;
      await q("SELECT pg_terminate_backend($1)", [pid]);
      for (let i = 0; i < 200 && !(await ended()); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await blocker.query("ROLLBACK");

      expect(await running).toMatchObject({ claimed: 1, succeeded: 0, retrying: 1, unrecorded: 0 });
      expect(await event(o.eventEnroll)).toMatchObject({
        status: "retrying",
        claim_token: null,
        last_error_code: "db_unavailable",
      });
      expect(await enrollments(o, o.learner2)).toBe(0);
      expect(await enrollmentAudits(o)).toEqual([]);

      await makeDue(o.eventEnroll);
      expect(await runOnce()).toMatchObject({ succeeded: 1 });
      expect(await enrollments(o, o.learner2)).toBe(1);
      expect(await enrollmentAudits(o)).toHaveLength(1);
      await retire(o);
    }, 30_000);

    it("closed between the change and COMMIT: only an event tells us; all undone, then one effect", async () => {
      const o = await newOrg("broken2");
      await makeDue(o.eventEnroll);
      const real = pool() as unknown as pg.Pool;
      let listeners = -1;
      const breaking: ProcessorPool = {
        async connect() {
          const c = await real.connect();
          const query = c.query.bind(c) as (text: string, params?: unknown[]) => Promise<never>;
          return {
            async query(text: string, params?: unknown[]) {
              if (text === "COMMIT" && listeners < 0) {
                const pid = await pidOf(c as unknown as pg.Client);
                const gone = new Promise((resolve) => c.once("end", resolve));
                // No query is running now. Without this listener the process would end here.
                listeners = c.listenerCount("error");
                if (listeners > 0) {
                  await q("SELECT pg_terminate_backend($1)", [pid]);
                  await gone;
                }
              }
              return query(text, params);
            },
            release: (broken) => c.release(broken),
            on: (name, listener) => c.on(name, listener),
            removeListener: (name, listener) => c.removeListener(name, listener),
          };
        },
      };
      expect(await runOnce(recording(createPgProcessorStore(breaking)))).toMatchObject({
        claimed: 1,
        succeeded: 0,
        retrying: 1,
      });
      expect(listeners).toBe(1);
      expect(await event(o.eventEnroll)).toMatchObject({
        status: "retrying",
        last_error_code: "db_unavailable",
      });
      expect(await enrollments(o, o.learner2)).toBe(0);

      await makeDue(o.eventEnroll);
      expect(await runOnce()).toMatchObject({ succeeded: 1 });
      expect(await enrollments(o, o.learner2)).toBe(1);
      expect(await enrollmentAudits(o)).toHaveLength(1);
      await retire(o);
    }, 30_000);
  });

  // ================================================================================= logs
  describe("logs", () => {
    it("no payload, claim token, learner/cohort id, PostgreSQL message or connection string in any log line", () => {
      expect(logLines.length).toBeGreaterThan(20);
      const text = logLines.join("\n");
      const url = new URL(TEST_DB.admin ?? "postgres://x");
      const forbidden = [
        ...tokens,
        ...pgMessages,
        ...orgs.flatMap((o) => [o.learner1, o.learner2, o.cohort, o.closedCohort]),
        TEST_DB.admin ?? "",
        url.password ? decodeURIComponent(url.password) : "",
        "cohortId",
        "learnerId",
        "enrollmentId",
        "claimToken",
        "claim_token",
      ].filter((s) => s.length > 0);
      for (const value of forbidden) {
        expect(text.includes(value), `log contains a forbidden value (${value.length} chars)`).toBe(
          false,
        );
      }
      // Every line is structured: known fields only.
      for (const line of logLines) {
        const { fields } = JSON.parse(line) as { fields: Record<string, unknown> };
        for (const key of Object.keys(fields)) {
          expect([
            "eventId",
            "eventType",
            "outcome",
            "durationMs",
            "kind",
            "code",
            "sqlstate",
            "status",
            "claim",
            "recordError",
            "recordSqlState",
            "claimed",
            "succeeded",
            "retrying",
            "failed",
            "deadLettered",
            "claimLost",
            "unrecorded",
            "stopped",
          ]).toContain(key);
        }
      }
    });
  });
});
