import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPgProcessorStore,
  type ClaimedEvent,
  type ProcessorPool,
  type ProcessorStore,
} from "@/server/integrations/processor/store";
import { APP_ROLE, INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Migration 0056: a worker crash followed by an archive must not leave an event unfinished.
 * Real test database, COMMITTED data, several connections. Waiting is proven with
 * pg_blocking_pids, never assumed from timing.
 *
 * A "crash" is a claim whose worker never calls the database again; the lease is then moved into
 * the past. Isolation: the file holds the processor queue lock; its organizations are deleted in
 * afterAll. Synthetic data only.
 */
const PROCESSOR = INTEGRATION_ROLES.processor;
const CLAIM_INVALID = { code: "42501", message: "claim_invalid" };
/** The final state of an event whose integration is archived (design 11.1 and 13, action 9). */
const ARCHIVED = {
  status: "failed",
  last_error_code: "integration_archived",
  finished: true,
  claimed: false,
  purged: false,
};

describe.skipIf(!hasTestDatabase)("0056 event recovery after an archive (real PostgreSQL)", () => {
  let releaseQueueLock: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  let store: ProcessorStore;
  let processorPool: pg.Pool;
  const clients: pg.Client[] = [];
  const orgs: Org[] = [];

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    admin = await connect();
    processorPool = new pg.Pool({ connectionString: TEST_DB.admin, max: 6 });
    processorPool.on(
      "connect",
      (c) => void c.query(`SET ROLE ${PROCESSOR}`).catch(() => undefined),
    );
    store = createPgProcessorStore(processorPool as unknown as ProcessorPool);
  });

  afterAll(async () => {
    // Connections first: a failed test may have left a transaction (and its locks) open.
    for (const c of clients) if (c !== admin) await c.end().catch(() => undefined);
    await processorPool?.end();
    if (orgs.length > 0) {
      await q("DELETE FROM organizations WHERE id = ANY($1)", [orgs.map((o) => o.id)]);
      const people = orgs.flatMap((o) => [o.owner, o.admin, o.coordinator, o.learner1, o.learner2]);
      await q("DELETE FROM users WHERE id = ANY($1)", [people]);
    }
    await admin?.end();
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
      await q("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
      await q("COMMIT");
      orgs.push(o);
      return o;
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  /** A due enrollment request (for learner2), older than anything else in the queue. */
  async function addEvent(o: Org, attempts = 0): Promise<string> {
    const id = randomUUID();
    await q(
      `INSERT INTO inbound_events (id, organization_id, integration_id, delivery_id, event_type,
                                   payload, payload_sha256, attempts, next_attempt_at)
       VALUES ($1, $2, $3, $4, 'enrollment.requested', $5::jsonb, $6, $7,
               now() - interval '10 years')`,
      [
        id,
        o.id,
        o.integration,
        `dlv-${id}`,
        JSON.stringify({ cohortId: o.cohort, learnerId: o.learner2 }),
        "a".repeat(64),
        attempts,
      ],
    );
    return id;
  }

  /** The real worker store claims this event. */
  async function claim(id: string): Promise<ClaimedEvent> {
    const event = await store.claimOne();
    expect(event?.eventId).toBe(id);
    return event!;
  }

  const expireLease = (id: string) =>
    q("UPDATE inbound_events SET lease_expires_at = now() - interval '1 minute' WHERE id = $1", [
      id,
    ]);

  /** Claimed by a worker that crashed; the lease has run out. */
  async function crashed(o: Org, attempts = 0) {
    const id = await addEvent(o, attempts);
    const lost = await claim(id);
    await expireLease(id);
    return { id, lost };
  }

  /** Two crashes at once: both claimed before either lease ends (a claim recovers old leases). */
  async function bothCrashed(x: Org, y: Org, attempts = 0) {
    const ids = [await addEvent(x, attempts), await addEvent(y, attempts)];
    const taken = [await store.claimOne(), await store.claimOne()];
    expect(taken.map((t) => t?.eventId).sort()).toEqual([...ids].sort());
    for (const id of ids) await expireLease(id);
    return ids;
  }

  async function event(id: string) {
    const { rows } = await q(
      `SELECT status::text, last_error_code, completed_at IS NOT NULL AS finished,
              claim_token IS NOT NULL AS claimed, payload IS NULL AS purged
         FROM inbound_events WHERE id = $1`,
      [id],
    );
    return rows[0];
  }

  /** Everything stored about an event: row, attempts and audit entries. */
  async function snapshot(id: string) {
    const row = await q("SELECT * FROM inbound_events WHERE id = $1", [id]);
    const attempts = await q(
      "SELECT * FROM inbound_event_attempts WHERE event_id = $1 ORDER BY replay_no, attempt_no",
      [id],
    );
    return { row: row.rows[0], attempts: attempts.rows, audits: await audits(id) };
  }

  async function attempts(id: string) {
    const { rows } = await q(
      `SELECT attempt_no, outcome, error_code, finished_at IS NOT NULL AS finished
         FROM inbound_event_attempts WHERE event_id = $1 ORDER BY replay_no, attempt_no`,
      [id],
    );
    return rows;
  }

  async function audits(targetId: string) {
    const { rows } = await q(
      `SELECT action, organization_id, actor_user_id, details FROM audit_events
        WHERE target_id = $1 ORDER BY created_at`,
      [targetId],
    );
    return rows;
  }

  const enrolled = async (o: Org) =>
    (
      await q(
        "SELECT 1 FROM enrollments WHERE organization_id = $1 AND cohort_id = $2 AND user_id = $3",
        [o.id, o.cohort, o.learner2],
      )
    ).rowCount;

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

  const ARCHIVE = "SELECT app.integration_archive($1, $2)";
  const CLAIM = "SELECT event_id FROM app.processor_claim_events($1)";
  const FAIL = "SELECT event_status FROM app.processor_fail_event($1, $2, 'internal', false)";

  async function archive(o: Org, c = admin) {
    await beginWeb(c, o);
    await c.query(ARCHIVE, [o.id, o.integration]);
    await c.query("COMMIT");
  }

  /** The code and message of a refused call. */
  const refusal = (work: Promise<unknown>) =>
    work.then(
      () => "not refused",
      (e: Error & { code?: string }) => ({ code: e.code, message: e.message }),
    );

  const pidOf = (c: pg.Client) => (c as unknown as { processID: number }).processID;

  async function waitUntilBlocked(waiting: pg.Client, holding: pg.Client) {
    for (let i = 0; i < 200; i++) {
      const { rows } = await q("SELECT $2::int = ANY (pg_blocking_pids($1::int)) AS blocked", [
        pidOf(waiting),
        pidOf(holding),
      ]);
      if (rows[0].blocked) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("the expected lock wait never happened");
  }

  // ============================================================================ the crash cases
  describe("worker crash and lease expiry", () => {
    it("active integration: retried by the next worker, which enrolls exactly once", async () => {
      const o = await newOrg("active");
      const { id, lost } = await crashed(o);
      const next = await claim(id); // recovery and the new claim are one call
      expect(next.claimToken).not.toBe(lost.claimToken);
      expect(await attempts(id)).toEqual([
        { attempt_no: 1, outcome: "lease_expired", error_code: "lease_expired", finished: true },
        { attempt_no: 2, outcome: null, error_code: null, finished: false },
      ]);
      expect(await store.process(next)).toEqual({ outcome: "created" });
      expect(await event(id)).toMatchObject({ status: "succeeded", finished: true });
      expect(await enrolled(o)).toBe(1);
    });

    it("archived integration: the event is finished as failed, not left retrying", async () => {
      const o = await newOrg("archived");
      const { id } = await crashed(o);
      await archive(o);
      expect(await event(id)).toMatchObject({ status: "processing" }); // archive leaves claims alone

      expect(await store.claimOne()).toBeNull();
      expect(await event(id)).toEqual(ARCHIVED);
      // The attempt says what happened to the worker; the event says why it ended.
      expect(await attempts(id)).toEqual([
        { attempt_no: 1, outcome: "lease_expired", error_code: "lease_expired", finished: true },
      ]);
      expect(await enrolled(o)).toBe(0);
      // As for every event an archive ends: the archive is audited, not each event.
      expect(await audits(id)).toEqual([]);
      expect(await audits(o.integration)).toMatchObject([
        { action: "integration.archived", organization_id: o.id, actor_user_id: o.owner },
      ]);
    });

    it("archived before the lease ends: nothing happens until then, then it is finished", async () => {
      const o = await newOrg("early");
      const id = await addEvent(o);
      await claim(id);
      await archive(o);
      const before = await snapshot(id);
      expect(await store.claimOne()).toBeNull(); // the lease still protects the worker
      expect(await snapshot(id)).toEqual(before);
      await expireLease(id);
      expect(await store.claimOne()).toBeNull();
      expect(await event(id)).toEqual(ARCHIVED);
    });

    it("last attempt: failed when archived, dead-lettered with an audit entry when active", async () => {
      const gone = await newOrg("lastgone");
      const live = await newOrg("lastlive");
      const [a, b] = await bothCrashed(gone, live, 5);
      await archive(gone);
      expect(await store.claimOne()).toBeNull();
      expect(await event(a)).toEqual(ARCHIVED);
      expect(await audits(a)).toEqual([]);
      expect(await event(b)).toMatchObject({
        status: "dead_lettered",
        last_error_code: "lease_expired",
      });
      expect(await audits(b)).toEqual([
        {
          action: "integration.event_dead_lettered",
          organization_id: live.id,
          actor_user_id: null,
          details: { integrationId: live.integration, errorCode: "lease_expired" },
        },
      ]);
    });

    it("a disabled integration keeps its event for later; archiving it then ends the event", async () => {
      const o = await newOrg("disabled");
      const { id } = await crashed(o);
      await q("UPDATE integrations SET status = 'disabled', disabled_at = now() WHERE id = $1", [
        o.integration,
      ]);
      expect(await store.claimOne()).toBeNull();
      expect(await event(id)).toMatchObject({ status: "retrying", finished: false });
      await archive(o);
      expect(await event(id)).toEqual(ARCHIVED);
    });
  });

  // ============================================================================== stale workers
  describe("a worker that comes back too late", () => {
    it("cannot complete or fail after its lease ended, before and after the recovery", async () => {
      for (const archived of [false, true]) {
        const o = await newOrg(`late${archived}`);
        const { id, lost } = await crashed(o);
        if (archived) await archive(o);
        const before = await snapshot(id);
        expect(await refusal(store.process(lost))).toEqual(CLAIM_INVALID);
        expect(await refusal(store.fail(lost, "internal", false))).toEqual(CLAIM_INVALID);
        expect(await refusal(store.fail(lost, "internal", true))).toEqual(CLAIM_INVALID);
        expect(await snapshot(id)).toEqual(before);

        const next = await store.claimOne(); // recovery (and a new claim when active)
        expect(next?.eventId ?? null).toBe(archived ? null : id);
        const recovered = await snapshot(id);
        expect(await refusal(store.process(lost))).toEqual(CLAIM_INVALID);
        expect(await refusal(store.fail(lost, "internal", true))).toEqual(CLAIM_INVALID);
        expect(await snapshot(id)).toEqual(recovered);
        expect(await enrolled(o)).toBe(0);
        if (next) await store.fail(next, "internal", true);
      }
    });

    it("cannot disturb the worker that took over, which then finishes normally", async () => {
      const o = await newOrg("takeover");
      const { id, lost } = await crashed(o);
      const second = await claim(id);
      const owned = await snapshot(id);
      const [late1, late2] = await Promise.all([
        refusal(store.process(lost)),
        refusal(store.fail(lost, "internal", true)),
      ]);
      expect([late1, late2]).toEqual([CLAIM_INVALID, CLAIM_INVALID]);
      expect(await snapshot(id)).toEqual(owned);
      expect(await store.process(second)).toEqual({ outcome: "created" });
      const done = await snapshot(id);
      expect(await refusal(store.fail(lost, "internal", true))).toEqual(CLAIM_INVALID);
      expect(await snapshot(id)).toEqual(done);
      expect(await enrolled(o)).toBe(1);
    });

    it("a live worker of an archived integration does no work and its failure is final", async () => {
      const o = await newOrg("live");
      const id = await addEvent(o);
      const mine = await claim(id);
      await archive(o);
      expect(await refusal(store.process(mine))).toEqual({
        code: "42501",
        message: "integration_inactive",
      });
      expect(await store.fail(mine, "integration_inactive", false)).toEqual({
        status: "failed",
        nextAttemptAt: null,
      });
      expect(await event(id)).toEqual(ARCHIVED);
      expect(await attempts(id)).toMatchObject([
        { outcome: "permanent_error", error_code: "integration_archived" },
      ]);
      expect(await enrolled(o)).toBe(0);
    });
  });

  // ================================================================================ concurrency
  describe("archive at the same moment (several connections)", () => {
    // A failure never waits for an archive. The event may then be `retrying` for a moment after
    // the archive; the next run (every minute) ends it.
    it("failure recorded while the archive is open: ended by the next run", async () => {
      const o = await newOrg("failrace");
      const archiver = await connect();
      const id = await addEvent(o);
      const mine = await claim(id);
      await beginWeb(archiver, o);
      await archiver.query(ARCHIVE, [o.id, o.integration]);
      expect(await store.fail(mine, "internal", false)).toMatchObject({ status: "retrying" });
      await archiver.query("COMMIT");
      expect(await store.claimOne()).toBeNull();
      expect(await event(id)).toEqual(ARCHIVED);
      expect(await attempts(id)).toMatchObject([
        { outcome: "transient_error", error_code: "internal" },
      ]);
    });

    it("archive while the failure is not yet committed: ended by the next run", async () => {
      const o = await newOrg("failfirst");
      const worker = await connect();
      const id = await addEvent(o);
      const mine = await claim(id);
      await beginProcessor(worker);
      const failed = await worker.query(FAIL, [id, mine.claimToken]);
      expect(failed.rows).toEqual([{ event_status: "retrying" }]);
      await archive(o);
      await worker.query("COMMIT");
      expect(await store.claimOne()).toBeNull();
      expect(await event(id)).toEqual(ARCHIVED);
    });

    it("recovery first: the archive waits for it and then ends the recovered event", async () => {
      const o = await newOrg("recfirst");
      const other = await newOrg("recfirst2");
      const [archiver, worker] = [await connect(), await connect()];
      const { id } = await crashed(o);
      const older = await addEvent(other); // takes the single claim, so `id` stays retrying
      await beginProcessor(worker);
      expect((await worker.query(CLAIM, [1])).rows).toEqual([{ event_id: older }]);
      const archiving = archive(o, archiver);
      await waitUntilBlocked(archiver, worker);
      await worker.query("COMMIT");
      await archiving;
      expect(await event(id)).toEqual(ARCHIVED);
      await expireLease(older);
      await store.fail(await claim(older), "internal", true);
    });

    it("recovery during an open archive: skipped without waiting, ended by the next run", async () => {
      const o = await newOrg("recrace");
      const other = await newOrg("recother");
      const archiver = await connect();
      const { id } = await crashed(o);
      const before = await snapshot(id);
      await beginWeb(archiver, o);
      await archiver.query(ARCHIVE, [o.id, o.integration]);
      expect(await store.claimOne()).toBeNull(); // not handed out again
      // One organization's open archive does not hold up another organization's events.
      expect(await store.process(await claim(await addEvent(other)))).toEqual({
        outcome: "created",
      });
      expect(await snapshot(id)).toEqual(before);
      await archiver.query("COMMIT");
      expect(await store.claimOne()).toBeNull();
      expect(await event(id)).toEqual(ARCHIVED);
    });

    it("a long-open change of one integration holds up neither claims nor failures", async () => {
      const o = await newOrg("locked");
      const other = await newOrg("lockother");
      const holder = await connect();
      const id = await addEvent(o);
      const mine = await claim(id);
      const work = await addEvent(other);
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM integrations WHERE id = $1 FOR UPDATE", [o.integration]);
      expect(await store.fail(mine, "lock_timeout", false)).toMatchObject({ status: "retrying" });
      expect(await store.process(await claim(work))).toEqual({ outcome: "created" });
      await holder.query("ROLLBACK");
      await archive(o);
      expect(await event(id)).toEqual(ARCHIVED);
    });

    it("an archived integration never gets a claim, also while the archive is still open", async () => {
      const o = await newOrg("noclaim");
      const archiver = await connect();
      const ids = [await addEvent(o), await addEvent(o)];
      await beginWeb(archiver, o);
      await archiver.query(ARCHIVE, [o.id, o.integration]);
      expect(await store.claimOne()).toBeNull();
      await archiver.query("COMMIT");
      expect(await store.claimOne()).toBeNull();
      for (const id of ids) {
        expect(await event(id)).toEqual(ARCHIVED);
        expect(await attempts(id)).toEqual([]);
      }
    });

    it("many at once (archive, failures, claims): no deadlock and no unfinished event", async () => {
      const workers = await Promise.all(Array.from({ length: 4 }, () => connect()));
      const archivers = await Promise.all(Array.from({ length: 4 }, () => connect()));
      const targets: { o: Org; live: ClaimedEvent; dead: string }[] = [];
      for (let i = 0; i < 12; i++) {
        const o = await newOrg(`many${i}`);
        const live = await claim(await addEvent(o));
        const deadId = await addEvent(o);
        await claim(deadId);
        targets.push({ o, live, dead: deadId });
      }
      for (const t of targets) await expireLease(t.dead);

      const outcomes: unknown[] = [];
      const note = (work: Promise<unknown>) =>
        work.then(
          () => undefined,
          (e: Error & { code?: string }) => void outcomes.push(`${e.code} ${e.message}`),
        );
      for (let i = 0; i < targets.length; i += 4) {
        const round = targets.slice(i, i + 4);
        await Promise.all([
          ...round.map((t, n) => note(archive(t.o, archivers[n]))),
          ...round.map((t) => note(store.fail(t.live, "internal", false))),
          ...workers.map((w) =>
            note(
              (async () => {
                await beginProcessor(w);
                await w.query(CLAIM, [2]);
                await w.query("COMMIT");
              })(),
            ),
          ),
        ]);
      }
      expect(outcomes).toEqual([]);

      // Claims won before an archive belong to workers that now "crash" too.
      const mine = targets.map((t) => t.o.id);
      await q(
        `UPDATE inbound_events SET lease_expires_at = now() - interval '1 minute'
          WHERE organization_id = ANY($1) AND status = 'processing'`,
        [mine],
      );
      expect(await store.claimOne()).toBeNull();
      const { rows } = await q(
        `SELECT status::text, last_error_code, count(*)::int AS n FROM inbound_events
          WHERE organization_id = ANY($1) GROUP BY 1, 2`,
        [mine],
      );
      expect(rows).toEqual([
        { status: "failed", last_error_code: "integration_archived", n: 2 * targets.length },
      ]);
      const open = await q(
        `SELECT 1 FROM inbound_event_attempts
          WHERE organization_id = ANY($1) AND finished_at IS NULL`,
        [mine],
      );
      expect(open.rowCount).toBe(0);
    }, 60_000);
  });

  // ======================================================= repeated runs, tenants, later steps
  it("recovery is idempotent: repeated and parallel runs change nothing more", async () => {
    const o = await newOrg("idem");
    const { id } = await crashed(o);
    await archive(o);
    const first = await Promise.all(Array.from({ length: 5 }, () => store.claimOne()));
    expect(first).toEqual([null, null, null, null, null]);
    const done = await snapshot(id);
    expect(done.attempts).toHaveLength(1);
    expect(await event(id)).toEqual(ARCHIVED);
    for (let i = 0; i < 3; i++) expect(await store.claimOne()).toBeNull();
    expect(await snapshot(id)).toEqual(done);
  });

  it("tenants: only the archived organization's event ends; the other one is processed", async () => {
    const a = await newOrg("ta");
    const b = await newOrg("tb");
    const [ea, eb] = await bothCrashed(a, b);
    await archive(a);
    expect(await event(ea)).toMatchObject({ status: "processing" });
    const next = await store.claimOne();
    expect(next?.eventId).toBe(eb);
    expect(await event(ea)).toEqual(ARCHIVED);
    // A token of one organization's event never opens the other's.
    const mixed = { ...next!, eventId: ea };
    expect(await refusal(store.process(mixed))).toEqual(CLAIM_INVALID);
    expect(await refusal(store.fail(mixed, "internal", true))).toEqual(CLAIM_INVALID);
    expect(await store.process(next!)).toEqual({ outcome: "created" });
    expect([await enrolled(a), await enrolled(b)]).toEqual([0, 1]);
    const rows = await q(
      `SELECT DISTINCT e.organization_id = a.organization_id AS same
         FROM inbound_events e JOIN inbound_event_attempts a ON a.event_id = e.id
        WHERE e.id = ANY($1)`,
      [[ea, eb]],
    );
    expect(rows.rows).toEqual([{ same: true }]);
  });

  it("afterwards: replay is refused, the payload goes after 30 days, the event after 180", async () => {
    const o = await newOrg("later");
    const { id } = await crashed(o);
    await archive(o);
    await store.claimOne();
    const ended = await snapshot(id);
    await beginWeb(admin, o);
    expect(await refusal(q("SELECT app.integration_admin_replay($1, $2)", [o.id, id]))).toEqual({
      code: "42501",
      message: "integration_inactive",
    });
    await q("ROLLBACK");
    expect(await snapshot(id)).toEqual(ended);

    const cleanAfter = async (days: number) => {
      await q(
        "UPDATE inbound_events SET completed_at = now() - make_interval(days => $2) WHERE id = $1",
        [id, days],
      );
      await beginProcessor(admin);
      await q("SELECT app.processor_retention_cleanup()");
      await q("COMMIT");
      return event(id);
    };
    expect(await cleanAfter(29)).toEqual(ARCHIVED);
    expect(await cleanAfter(31)).toEqual({ ...ARCHIVED, purged: true });
    expect(await attempts(id)).toHaveLength(1); // the history outlives the payload
    expect(await cleanAfter(181)).toBeUndefined();
  });

  // =============================================================================== permissions
  it("0056: owner, SECURITY DEFINER, search_path and grants are unchanged", async () => {
    const { rows } = await q(
      `SELECT p.proname::text AS f, pg_get_userbyid(p.proowner)::text AS owner,
              p.prosecdef AS definer, p.proconfig AS config,
              ARRAY(SELECT coalesce(r.rolname::text, 'PUBLIC') FROM aclexplode(p.proacl) a
                      LEFT JOIN pg_roles r ON r.oid = a.grantee
                     WHERE a.grantee <> p.proowner ORDER BY 1) AS grantees
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app' AND p.proname IN ('processor_claim_events', 'processor_fail_event')
        ORDER BY 1`,
    );
    const common = {
      owner: "credentialtrack_rls",
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      grantees: [PROCESSOR],
    };
    expect(rows).toEqual([
      { f: "processor_claim_events", ...common },
      { f: "processor_fail_event", ...common },
    ]);
  });
});
