import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPgProcessorStore,
  type ProcessorPool,
  type ProcessorStore,
} from "@/server/integrations/processor/store";
import { runEventProcessor } from "@/server/integrations/processor/worker";
import { APP_ROLE, INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.6 Gate 1 (0055): event replay against the real test database, with COMMITTED data and
 * several connections, so locks and concurrent transactions behave as in production. Waiting is
 * proven with pg_blocking_pids, never assumed from timing.
 *
 * Isolation: the file holds the processor queue lock; every organization is its own and is
 * deleted in afterAll. Synthetic data only.
 */
const { processor: PROCESSOR, api: API, ingest: INGEST } = INTEGRATION_ROLES;

type Refusal = { code?: string; message: string };
const DENIED = { code: "42501", message: "You do not have permission to manage integrations" };
const NOT_FOUND = { code: "P0002", message: "event_not_found" };
const NOT_REPLAYABLE = { code: "23514", message: "event_not_replayable" };

describe.skipIf(!hasTestDatabase)("Stage 13.6 event replay (real PostgreSQL)", () => {
  let releaseQueueLock: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  let store: ProcessorStore;
  let processorPool: pg.Pool;
  const clients: pg.Client[] = [];
  const orgs: Org[] = [];
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    admin = await connect();
    processorPool = new pg.Pool({ connectionString: TEST_DB.admin, max: 2 });
    processorPool.on(
      "connect",
      (c) => void c.query(`SET ROLE ${PROCESSOR}`).catch(() => undefined),
    );
    store = createPgProcessorStore(processorPool as unknown as ProcessorPool);
  });

  afterAll(async () => {
    await processorPool?.end();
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

  /** A committed organization; its two fixture events are deleted. */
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

  interface EventOptions {
    type?: "ping" | "enrollment.requested";
    status?: "pending" | "processing" | "retrying" | "succeeded" | "failed" | "dead_lettered";
    replays?: number;
    finishedDaysAgo?: number;
    integration?: string;
    learner?: string;
  }

  /** An event after one attempt, in the given state (default: a failed enrollment request). */
  async function addEvent(o: Org, options: EventOptions = {}): Promise<string> {
    const { type = "enrollment.requested", status = "failed", replays = 0 } = options;
    const id = randomUUID();
    const final = ["succeeded", "failed", "dead_lettered"].includes(status);
    const payload =
      type === "ping" ? {} : { cohortId: o.cohort, learnerId: options.learner ?? o.learner2 };
    await q(
      `INSERT INTO inbound_events (id, organization_id, integration_id, delivery_id, event_type,
                                   payload, payload_sha256, status, attempts, replay_count,
                                   last_error_code, completed_at, next_attempt_at, claim_token,
                                   lease_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8::inbound_event_status,1,$9,$10,
               CASE WHEN $11::boolean THEN now() - make_interval(days => $12::int) END,
               now() + interval '1 day',
               CASE WHEN $13::boolean THEN gen_random_uuid() END,
               CASE WHEN $13::boolean THEN now() + interval '10 minutes' END)`,
      [
        id,
        o.id,
        options.integration ?? o.integration,
        `dlv-${id}`,
        type,
        JSON.stringify(payload),
        "a".repeat(64),
        status,
        replays,
        status === "failed" || status === "dead_lettered" ? "internal" : null,
        final,
        options.finishedDaysAgo ?? 1,
        status === "processing",
      ],
    );
    const open = status === "processing";
    const outcome = open ? null : status === "succeeded" ? "succeeded" : "permanent_error";
    await q(
      `INSERT INTO inbound_event_attempts (organization_id, event_id, attempt_no, replay_no,
                                           finished_at, outcome, error_code)
       VALUES ($1, $2, 1, $3, CASE WHEN $4::boolean THEN NULL ELSE now() END, $5, $6)`,
      [o.id, id, replays, open, outcome, outcome === "permanent_error" ? "internal" : null],
    );
    return id;
  }

  async function event(id: string) {
    const { rows } = await q(
      `SELECT status::text, attempts, replay_count, last_error_code, result_ref,
              completed_at IS NOT NULL AS finished, payload IS NULL AS purged
         FROM inbound_events WHERE id = $1`,
      [id],
    );
    return rows[0];
  }

  async function replayAudits(id: string) {
    const { rows } = await q(
      `SELECT organization_id, actor_user_id, target_type, details FROM audit_events
        WHERE action = 'integration.event_replayed' AND target_id = $1 ORDER BY created_at`,
      [id],
    );
    return rows;
  }

  async function enrollments(o: Org, learner = o.learner2) {
    const { rows } = await q(
      "SELECT id FROM enrollments WHERE organization_id = $1 AND cohort_id = $2 AND user_id = $3",
      [o.id, o.cohort, learner],
    );
    return rows;
  }

  /** Opens a transaction exactly as the web app does: user, organization, restricted role. */
  async function beginWeb(c: pg.Client, userId: string, orgId: string) {
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
      [userId, orgId],
    );
    await c.query(`SET LOCAL ROLE ${APP_ROLE}`);
  }

  const REPLAY = "SELECT app.integration_admin_replay($1, $2) AS r";
  const ARCHIVE = "SELECT app.integration_archive($1, $2)";

  /** Commits on success; rolls back and returns the refusal otherwise. */
  async function finish(c: pg.Client, work: Promise<pg.QueryResult>): Promise<string | Refusal> {
    try {
      const { rows } = await work;
      await c.query("COMMIT");
      return (rows[0]?.r as string) ?? "done";
    } catch (error) {
      await c.query("ROLLBACK");
      return { code: (error as Refusal).code, message: (error as Error).message };
    }
  }

  /** One web replay in its own transaction. */
  async function replay(o: Org, eventId: string, as = o.owner, c = admin, contextOrg = o.id) {
    await beginWeb(c, as, contextOrg);
    return finish(c, c.query(REPLAY, [o.id, eventId]));
  }

  /** One API replay in its own transaction, as the integration's API client. */
  async function apiReplay(o: Org, eventId: string) {
    await q("BEGIN");
    await q(
      `SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true),
              set_config('app.integration_id', $3, true),
              set_config('app.integration_client_id', $4, true)`,
      [o.owner, o.id, o.integration, o.clientId],
    );
    await q(`SET LOCAL ROLE ${API}`);
    return finish(admin, q("SELECT app.api_replay_event($1) AS r", [eventId]));
  }

  /** Expects a refusal that changed nothing: same event row, no new audit entry. */
  async function expectRefused(id: string, attempt: () => Promise<unknown>, refusal: Refusal) {
    const row = async () =>
      (await q("SELECT * FROM inbound_events WHERE id = $1", [id])).rows[0] as unknown;
    const before = await row();
    const audits = (await replayAudits(id)).length;
    expect(await attempt()).toEqual(refusal);
    expect(await row()).toEqual(before);
    expect(await replayAudits(id)).toHaveLength(audits);
  }

  /** The backend pid from the connection start-up (known even while the connection is busy). */
  const pidOf = (c: pg.Client) => (c as unknown as { processID: number }).processID;

  /** Waits until `waiting` is blocked by `holding` (the wait is real, not assumed). */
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

  /** Changes a member without the membership guard: this transaction only (a manual repair). */
  async function forceMember(o: Org, userId: string, change: string) {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      const r = await q(
        `UPDATE memberships SET ${change} WHERE organization_id = $1 AND user_id = $2`,
        [o.id, userId],
      );
      expect(r.rowCount).toBe(1);
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  const setActing = (o: Org, userId: string) =>
    q("UPDATE integrations SET acting_user_id = $2 WHERE id = $1", [o.integration, userId]);

  /** Runs the real processor for exactly this event. */
  async function processEvent(id: string) {
    await q(
      "UPDATE inbound_events SET next_attempt_at = now() - interval '10 years' WHERE id = $1",
      [id],
    );
    return runEventProcessor({ store, log: silent }, { maxEvents: 1 });
  }

  // ==================================================================== who may replay what
  describe("authorization", () => {
    it.each(["owner", "admin"] as const)(
      "the %s can replay failed and dead-lettered events; the audit names them",
      async (role) => {
        const o = await newOrg(`ok${role}`);
        for (const status of ["failed", "dead_lettered"] as const) {
          const id = await addEvent(o, { status, replays: 2 });
          expect(await replay(o, id, o[role])).toBe("pending");
          expect(await event(id)).toEqual({
            status: "pending",
            attempts: 0,
            replay_count: 3,
            last_error_code: null,
            result_ref: null,
            finished: false,
            purged: false,
          });
          expect(await replayAudits(id)).toEqual([
            {
              organization_id: o.id,
              actor_user_id: o[role],
              target_type: "inbound_event",
              details: { integrationId: o.integration, source: "web", replayNo: 3 },
            },
          ]);
          // The earlier attempt stays in the history.
          const attempts = await q(
            "SELECT replay_no, attempt_no FROM inbound_event_attempts WHERE event_id = $1",
            [id],
          );
          expect(attempts.rows).toEqual([{ replay_no: 2, attempt_no: 1 }]);
        }
      },
    );

    it("the API replays with the same rules, as the integration's acting member", async () => {
      const o = await newOrg("api");
      const id = await addEvent(o);
      expect(await apiReplay(o, id)).toBe("pending");
      expect(await replayAudits(id)).toEqual([
        {
          organization_id: o.id,
          actor_user_id: o.owner,
          target_type: "inbound_event",
          details: { integrationId: o.integration, source: "api", replayNo: 1 },
        },
      ]);
      await expectRefused(id, () => apiReplay(o, id), NOT_REPLAYABLE);
    });

    it("other roles, strangers, a disabled admin and a suspended organization are refused", async () => {
      const o = await newOrg("denied");
      const id = await addEvent(o);
      for (const who of [o.coordinator, o.learner1, randomUUID()]) {
        await expectRefused(id, () => replay(o, id, who), DENIED);
      }
      await forceMember(o, o.admin, "role = 'assessor'");
      await expectRefused(id, () => replay(o, id, o.admin), DENIED);
      await forceMember(o, o.admin, "role = 'admin', status = 'disabled'");
      await expectRefused(id, () => replay(o, id, o.admin), DENIED);

      await q("UPDATE organizations SET status = 'suspended' WHERE id = $1", [o.id]);
      await expectRefused(id, () => replay(o, id), DENIED);
      await q("UPDATE organizations SET status = 'active' WHERE id = $1", [o.id]);
      expect(await replay(o, id)).toBe("pending"); // the event itself was fine all along
    });

    it("no login role can call the core function or change an event directly", async () => {
      const o = await newOrg("direct");
      const id = await addEvent(o);
      const codeAs = async (role: string, sql: string, params: unknown[]) => {
        await beginWeb(admin, o.owner, o.id);
        await q(`SET LOCAL ROLE ${role}`);
        const r = await finish(admin, q(sql, params));
        return typeof r === "string" ? r : r.code;
      };
      const core = "SELECT app.integration_replay_core($1, NULL, $2, $3, 'web') AS r";
      const update = "UPDATE public.inbound_events SET status = 'pending' WHERE id = $1";
      for (const role of [APP_ROLE, API, PROCESSOR, INGEST]) {
        expect(await codeAs(role, core, [o.id, id, o.owner]), role).toBe("42501");
        expect(await codeAs(role, update, [id]), role).toBe("42501");
      }
      for (const role of [API, PROCESSOR, INGEST]) {
        expect(await codeAs(role, REPLAY, [o.id, id]), role).toBe("42501");
      }
      expect(await event(id)).toMatchObject({ status: "failed", replay_count: 0 });
      expect(await replayAudits(id)).toEqual([]);
    });

    it("cross-tenant: another organization's event is refused in every combination", async () => {
      const a = await newOrg("ta");
      const b = await newOrg("tb");
      const theirs = await addEvent(b);
      // A's owner, in A, names B's event (the same answer as for an id that does not exist).
      await expectRefused(theirs, () => replay(a, theirs), NOT_FOUND);
      await expectRefused(theirs, () => replay(a, randomUUID()), NOT_FOUND);
      // A's owner names B as the organization, in A's context and in B's context.
      await expectRefused(theirs, () => replay(b, theirs, a.owner, admin, a.id), DENIED);
      await expectRefused(theirs, () => replay(b, theirs, a.owner), DENIED);
      // A's API client names B's event.
      await expectRefused(theirs, () => apiReplay(a, theirs), NOT_FOUND);

      // Same organization, another integration: an API client only reaches its own events.
      const other = randomUUID();
      await q(
        `INSERT INTO integrations (id, organization_id, public_id, name, acting_user_id, scopes,
                                   allowed_event_types, created_by_user_id)
         VALUES ($1, $2, $3, 'Other', $4, '{enrollments.write}', '{enrollment.requested}', $4)`,
        [other, a.id, `int_${randomUUID().replace(/-/g, "").slice(0, 22)}`, a.owner],
      );
      const sibling = await addEvent(a, { integration: other });
      await expectRefused(sibling, () => apiReplay(a, sibling), NOT_FOUND);
      expect(await replay(a, sibling)).toBe("pending"); // the organization's owner may
    });
  });

  // ============================================ the integration, checked at replay time (new)
  describe("the integration's current state decides at once", () => {
    it("an invalid acting member is refused by the replay itself; reassigning fixes it", async () => {
      const o = await newOrg("acting");
      await setActing(o, o.admin);
      const enrollment = await addEvent(o);
      const ping = await addEvent(o, { type: "ping" });
      const invalid = { code: "42501", message: "acting_member_invalid" };

      for (const change of ["status = 'disabled'", "status = 'active', role = 'learner'"]) {
        await forceMember(o, o.admin, change);
        for (const id of [enrollment, ping]) {
          await expectRefused(id, () => replay(o, id), invalid);
        }
      }
      // A Coordinator may enroll learners but not manage integrations: the same rule as the
      // processor's, per event type.
      await forceMember(o, o.admin, "role = 'coordinator'");
      await expectRefused(ping, () => replay(o, ping), invalid);
      expect(await replay(o, enrollment)).toBe("pending");

      await setActing(o, o.owner);
      expect(await replay(o, ping)).toBe("pending");
    });

    it("a disabled or archived integration, a removed scope or event type are refused", async () => {
      const o = await newOrg("config");
      const id = await addEvent(o);
      const set = (sql: string) =>
        q(`UPDATE integrations SET ${sql} WHERE id = $1`, [o.integration]);
      const refusedWith = (message: string, eventId = id) =>
        expectRefused(eventId, () => replay(o, eventId), { code: "42501", message });

      await set("status = 'disabled', disabled_at = now()");
      await refusedWith("integration_inactive");
      await set("status = 'active', disabled_at = NULL, scopes = '{events.read}'");
      await refusedWith("scope_not_allowed");
      await set("scopes = '{enrollments.write}', allowed_event_types = '{ping}'");
      await refusedWith("event_type_not_allowed");
      await set("allowed_event_types = '{ping,enrollment.requested}'");
      expect(await replay(o, id)).toBe("pending");

      const late = await addEvent(o);
      await set("status = 'archived', archived_at = now()");
      await refusedWith("integration_inactive", late);
    });
  });

  // ============================================================= the existing rules still hold
  it("eligibility: only failed and dead-lettered events with a payload; at most 100 replays", async () => {
    const o = await newOrg("rules");
    for (const status of ["pending", "processing", "retrying", "succeeded"] as const) {
      const id = await addEvent(o, { status });
      await expectRefused(id, () => replay(o, id), NOT_REPLAYABLE);
    }
    const purged = await addEvent(o);
    await q("UPDATE inbound_events SET payload = NULL, payload_purged_at = now() WHERE id = $1", [
      purged,
    ]);
    const isPurged = { code: "23514", message: "event_payload_purged" };
    await expectRefused(purged, () => replay(o, purged), isPurged);

    const last = await addEvent(o, { replays: 99 });
    expect(await replay(o, last)).toBe("pending"); // number 100
    expect(await event(last)).toMatchObject({ replay_count: 100 });
    const over = await addEvent(o, { replays: 100 });
    const atLimit = { code: "23514", message: "event_replay_limit" };
    await expectRefused(over, () => replay(o, over), atLimit);
  });

  // ============================================================================= concurrency
  describe("concurrent changes (several connections)", () => {
    it("archive first: the replay waits, then is refused; no event is left behind", async () => {
      const o = await newOrg("racea");
      const [archiver, replayer] = [await connect(), await connect()];
      const id = await addEvent(o);
      await beginWeb(archiver, o.owner, o.id);
      await archiver.query(ARCHIVE, [o.id, o.integration]);

      const waiting = replay(o, id, o.owner, replayer);
      await waitUntilBlocked(replayer, archiver);
      await archiver.query("COMMIT");
      expect(await waiting).toEqual({ code: "42501", message: "integration_inactive" });
      expect(await event(id)).toMatchObject({ status: "failed", replay_count: 0, finished: true });
      expect(await replayAudits(id)).toEqual([]);
    });

    it("replay first: the archive waits, then fails the replayed event too", async () => {
      const o = await newOrg("raceb");
      const [archiver, replayer] = [await connect(), await connect()];
      const id = await addEvent(o);
      await beginWeb(replayer, o.owner, o.id);
      expect((await replayer.query(REPLAY, [o.id, id])).rows[0].r).toBe("pending");

      await beginWeb(archiver, o.owner, o.id);
      const archiving = finish(archiver, archiver.query(ARCHIVE, [o.id, o.integration]));
      await waitUntilBlocked(archiver, replayer);
      await replayer.query("COMMIT");
      expect(await archiving).toBe("done");
      // Final again, so the retention clean-up will purge it. The replay is still on record.
      expect(await event(id)).toMatchObject({
        status: "failed",
        last_error_code: "integration_archived",
        finished: true,
        replay_count: 1,
      });
      expect(await replayAudits(id)).toHaveLength(1);
    });

    it("a replay waits for an open reassignment and then uses the NEW acting member", async () => {
      const o = await newOrg("reassign");
      await setActing(o, o.admin);
      await forceMember(o, o.admin, "status = 'disabled'");
      const id = await addEvent(o);
      const [manager, replayer] = [await connect(), await connect()];
      await beginWeb(manager, o.owner, o.id);
      await manager.query("SELECT app.integration_reassign($1, $2, $3)", [
        o.id,
        o.integration,
        o.owner,
      ]);
      const waiting = replay(o, id, o.owner, replayer);
      await waitUntilBlocked(replayer, manager);
      await manager.query("COMMIT");
      expect(await waiting).toBe("pending");
    });

    it("two replays of one event: the second waits and is refused; one audit entry", async () => {
      const o = await newOrg("twice");
      const [first, second] = [await connect(), await connect()];
      const id = await addEvent(o);
      await beginWeb(first, o.owner, o.id);
      expect((await first.query(REPLAY, [o.id, id])).rows[0].r).toBe("pending");
      const waiting = replay(o, id, o.admin, second);
      await waitUntilBlocked(second, first);
      await first.query("COMMIT");
      expect(await waiting).toEqual(NOT_REPLAYABLE);
      expect(await event(id)).toMatchObject({ status: "pending", replay_count: 1 });
      expect(await replayAudits(id)).toHaveLength(1);
    });

    it("a rolled-back replay leaves nothing: the waiting second replay succeeds", async () => {
      const o = await newOrg("rollback");
      const [first, second] = [await connect(), await connect()];
      const id = await addEvent(o);
      await beginWeb(first, o.owner, o.id);
      await first.query(REPLAY, [o.id, id]);
      const waiting = replay(o, id, o.admin, second);
      await waitUntilBlocked(second, first);
      await first.query("ROLLBACK");
      expect(await waiting).toBe("pending");
      const audits = await replayAudits(id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actor_user_id: o.admin, details: { replayNo: 1 } });
    });

    it("8 replays at once, also at the limit: exactly one wins, 100 is never passed", async () => {
      const o = await newOrg("many");
      const connections = await Promise.all(Array.from({ length: 8 }, () => connect()));
      for (const replays of [0, 99]) {
        const id = await addEvent(o, { replays });
        const results = await Promise.all(connections.map((c) => replay(o, id, o.owner, c)));
        expect(results.filter((r) => r === "pending")).toHaveLength(1);
        expect(results.filter((r) => r !== "pending")).toEqual(Array(7).fill(NOT_REPLAYABLE));
        expect(await event(id)).toMatchObject({ status: "pending", replay_count: replays + 1 });
        expect(await replayAudits(id)).toHaveLength(1);
      }
    });

    it("processor, replay and archive together: no deadlock, consistent result", async () => {
      const o = await newOrg("three");
      const [worker, replayer, archiver] = [await connect(), await connect(), await connect()];
      const id = await addEvent(o, { type: "ping", status: "processing" });
      const claim = await q("SELECT claim_token FROM inbound_events WHERE id = $1", [id]);
      // The worker holds the event; the replay holds the integration (shared) and waits for the
      // event; the archive waits for the integration. Then the worker needs the integration too.
      await worker.query("BEGIN");
      await worker.query("SELECT 1 FROM inbound_events WHERE id = $1 FOR UPDATE", [id]);
      const replaying = replay(o, id, o.owner, replayer);
      await waitUntilBlocked(replayer, worker);
      await beginWeb(archiver, o.owner, o.id);
      const archiving = finish(archiver, archiver.query(ARCHIVE, [o.id, o.integration]));
      await waitUntilBlocked(archiver, replayer);

      await worker.query(`SET LOCAL ROLE ${PROCESSOR}`);
      await worker.query("SELECT app.processor_process_event($1, $2)", [
        id,
        claim.rows[0].claim_token,
      ]);
      await worker.query("COMMIT");
      expect(await replaying).toEqual(NOT_REPLAYABLE); // it succeeded meanwhile
      expect(await archiving).toBe("done");
      expect(await event(id)).toMatchObject({ status: "succeeded", replay_count: 0 });
    });
  });

  // ================================================================ retention clean-up (0055)
  describe("retention clean-up", () => {
    const CLEANUP = "SELECT app.processor_retention_cleanup() AS r";

    it.each([40, 200])(
      "waits for an open replay, then keeps the event and its payload (%i days old)",
      async (finishedDaysAgo) => {
        const o = await newOrg(`clean${finishedDaysAgo}`);
        const [replayer, cleaner] = [await connect(), await connect()];
        const id = await addEvent(o, { finishedDaysAgo });
        await beginWeb(replayer, o.owner, o.id);
        await replayer.query(REPLAY, [o.id, id]);
        await cleaner.query(`SET ROLE ${PROCESSOR}`);
        const cleaning = cleaner.query(CLEANUP);
        await waitUntilBlocked(cleaner, replayer);
        await replayer.query("COMMIT");
        await cleaning;
        expect(await event(id)).toMatchObject({ status: "pending", purged: false });
        expect(await processEvent(id)).toMatchObject({ claimed: 1, succeeded: 1 });
        expect(await enrollments(o)).toHaveLength(1);
      },
    );

    it("clean-up first: the waiting replay is refused; old events are still removed", async () => {
      const o = await newOrg("cleanfirst");
      const [replayer, cleaner] = [await connect(), await connect()];
      const recent = await addEvent(o, { finishedDaysAgo: 29 });
      const old = await addEvent(o, { finishedDaysAgo: 31 });
      const ancient = await addEvent(o, { finishedDaysAgo: 181 });
      await cleaner.query("BEGIN");
      await cleaner.query(`SET LOCAL ROLE ${PROCESSOR}`);
      await cleaner.query(CLEANUP);
      const waiting = replay(o, old, o.owner, replayer);
      await waitUntilBlocked(replayer, cleaner);
      await cleaner.query("COMMIT");
      expect(await waiting).toEqual({ code: "23514", message: "event_payload_purged" });
      expect(await event(old)).toMatchObject({ status: "failed", purged: true });
      expect(await event(recent)).toMatchObject({ status: "failed", purged: false });
      expect(await event(ancient)).toBeUndefined();
    });
  });

  // ===================================================== a replayed event in the real processor
  describe("processing after a replay", () => {
    it("the replay changes no business data; the processor then enrolls exactly once", async () => {
      const o = await newOrg("process");
      const id = await addEvent(o);
      expect(await replay(o, id)).toBe("pending");
      expect(await enrollments(o)).toEqual([]);

      expect(await processEvent(id)).toMatchObject({ claimed: 1, succeeded: 1 });
      const created = await enrollments(o);
      expect(created).toHaveLength(1);
      expect(await event(id)).toMatchObject({
        status: "succeeded",
        replay_count: 1,
        result_ref: { enrollmentId: created[0].id, outcome: "created" },
      });
      const attempts = await q(
        `SELECT replay_no, attempt_no, outcome FROM inbound_event_attempts
          WHERE event_id = $1 ORDER BY replay_no, attempt_no`,
        [id],
      );
      expect(attempts.rows).toEqual([
        { replay_no: 0, attempt_no: 1, outcome: "permanent_error" },
        { replay_no: 1, attempt_no: 1, outcome: "succeeded" },
      ]);
      await expectRefused(id, () => replay(o, id), NOT_REPLAYABLE);
      expect(await enrollments(o)).toHaveLength(1);
    });

    it("replaying finished work gives already_enrolled, never a second enrollment", async () => {
      const o = await newOrg("idem");
      // learner1 is already enrolled (fixture); two events ask for learner2.
      const events = [
        await addEvent(o, { learner: o.learner1 }),
        await addEvent(o),
        await addEvent(o),
      ];
      const outcomes: unknown[] = [];
      for (const id of events) {
        expect(await replay(o, id)).toBe("pending");
        expect(await processEvent(id)).toMatchObject({ succeeded: 1 });
        outcomes.push((await event(id)).result_ref.outcome);
      }
      expect(outcomes).toEqual(["already_enrolled", "created", "already_enrolled"]);
      expect(await enrollments(o, o.learner1)).toHaveLength(1);
      expect(await enrollments(o)).toHaveLength(1);
    });
  });

  // ======================================================================= migration 0055 itself
  it("0055: owner, SECURITY DEFINER, search_path and grants are unchanged; the index exists", async () => {
    const { rows } = await q(
      `SELECT p.proname::text AS f, pg_get_userbyid(p.proowner)::text AS owner,
              p.prosecdef AS definer, p.proconfig AS config,
              ARRAY(SELECT coalesce(r.rolname::text, 'PUBLIC') FROM aclexplode(p.proacl) a
                      LEFT JOIN pg_roles r ON r.oid = a.grantee
                     WHERE a.grantee <> p.proowner ORDER BY 1) AS grantees
         FROM pg_proc p
        WHERE p.oid = ANY (ARRAY[
          'app.integration_replay_core(uuid,uuid,uuid,uuid,text)',
          'app.integration_admin_replay(uuid,uuid)', 'app.api_replay_event(uuid)',
          'app.processor_retention_cleanup()']::regprocedure[])
        ORDER BY 1`,
    );
    const common = {
      owner: "credentialtrack_rls",
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
    };
    expect(rows).toEqual([
      { f: "api_replay_event", grantees: [API], ...common },
      { f: "integration_admin_replay", grantees: [APP_ROLE], ...common },
      { f: "integration_replay_core", grantees: [], ...common }, // internal: the owner only
      { f: "processor_retention_cleanup", grantees: [PROCESSOR], ...common },
    ]);
    const index = await q(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'inbound_events_received_idx'",
    );
    expect(index.rows[0].indexdef).toContain("(organization_id, received_at, id)");
  });
});
