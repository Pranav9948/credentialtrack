import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPgProcessorStore,
  type ProcessorPool,
  type ProcessorStore,
} from "@/server/integrations/processor/store";
import { runEventProcessor } from "@/server/integrations/processor/worker";
import { APP_ROLE, INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.6 Gate 4 (T1-T19): the replay service on real PostgreSQL, called exactly as the web
 * app calls it (restricted role, RLS, the app's pool settings). Data is COMMITTED and several
 * connections are used; waiting is proven with pg_blocking_pids, never assumed from timing.
 *
 * Isolation: the file holds the processor queue lock; every organization is its own and is
 * deleted in afterAll. Synthetic data only.
 */
const PROCESSOR = INTEGRATION_ROLES.processor;
const APP_NAME = `replay-test-${randomUUID().slice(0, 8)}`;

type Status = "pending" | "processing" | "retrying" | "succeeded" | "failed" | "dead_lettered";
type Query = (...args: unknown[]) => Promise<unknown>;

const FORBIDDEN = { code: "FORBIDDEN", message: "Only owners and admins can replay events." };
const NOT_FOUND = { code: "NOT_FOUND", message: "Event not found." };
const rule = (message: string) => ({ code: "RULE_VIOLATION", message });
const NOT_REPLAYABLE = rule(
  "This event is already waiting or finished. The page shows its current status.",
);
const INACTIVE = rule(
  "The integration is disabled or archived. Only events of active integrations can be replayed.",
);
const STALE = {
  code: "CONFLICT",
  message: "This event was replayed after you opened the page. Check its current status first.",
};
const UNCONFIRMED = {
  code: "UNAVAILABLE",
  message:
    "We could not confirm whether the event was replayed. Check its status before you try again.",
};

describe.skipIf(!hasTestDatabase)("Stage 13.6 replay service (real PostgreSQL)", () => {
  let releaseQueueLock: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  let svc: typeof import("@/server/integrations/event-replay");
  let logs: typeof import("@/server/log/logger");
  let pool: pg.Pool;
  let store: ProcessorStore;
  let processorPool: pg.Pool;
  const clients: pg.Client[] = [];
  const orgs: Org[] = [];
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/integrations/event-replay");
    logs = await import("@/server/log/logger");
    const client = await import("@/server/db/client");
    // The app's own pool settings, with a name of its own so that its waits can be observed.
    pool = client.createPool(client.poolConfig({ applicationName: APP_NAME, max: 10 }));
    (globalThis as unknown as { ctPool?: pg.Pool }).ctPool = pool;
    expect(client.getDb().$client).toBe(pool);

    admin = await connect();
    processorPool = new pg.Pool({ connectionString: TEST_DB.admin, max: 2 });
    processorPool.on(
      "connect",
      (c) => void c.query(`SET ROLE ${PROCESSOR}`).catch(() => undefined),
    );
    store = createPgProcessorStore(processorPool as unknown as ProcessorPool);
  });

  beforeEach(() => svc.eventReplayLimiter.reset());

  afterAll(async () => {
    await processorPool?.end();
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
    status?: Status;
    replays?: number;
    learner?: string;
    finishedDaysAgo?: number;
    purged?: boolean;
  }

  /** A committed enrollment event after one attempt (default: failed). */
  async function addEvent(o: Org, options: EventOptions = {}): Promise<string> {
    const { status = "failed", replays = 0, purged = false } = options;
    const id = randomUUID();
    const bad = status === "failed" || status === "dead_lettered";
    await q(
      `INSERT INTO inbound_events (id, organization_id, integration_id, delivery_id, event_type,
                                   payload, payload_purged_at, payload_sha256, status, attempts,
                                   replay_count, last_error_code, completed_at, next_attempt_at,
                                   claim_token, lease_expires_at)
       VALUES ($1,$2,$3,$4,'enrollment.requested',
               CASE WHEN $5::boolean THEN NULL ELSE $6::jsonb END,
               CASE WHEN $5::boolean THEN now() END,
               $7,$8::inbound_event_status,1,$9,$10,
               CASE WHEN $11::boolean THEN now() - make_interval(days => $12::int) END,
               now() + interval '1 day',
               CASE WHEN $13::boolean THEN gen_random_uuid() END,
               CASE WHEN $13::boolean THEN now() + interval '10 minutes' END)`,
      [
        id,
        o.id,
        o.integration,
        `dlv-${id}`,
        purged,
        JSON.stringify({ cohortId: o.cohort, learnerId: options.learner ?? o.learner2 }),
        "a".repeat(64),
        status,
        replays,
        bad ? "internal" : null,
        bad || status === "succeeded",
        options.finishedDaysAgo ?? 1,
        status === "processing",
      ],
    );
    await q(
      `INSERT INTO inbound_event_attempts (organization_id, event_id, attempt_no, replay_no,
                                           finished_at, outcome, error_code)
       VALUES ($1, $2, 1, $3, now(), 'permanent_error', 'internal')`,
      [o.id, id, replays],
    );
    return id;
  }

  async function event(id: string) {
    const { rows } = await q(
      `SELECT status::text, attempts, replay_count, last_error_code,
              completed_at IS NOT NULL AS finished FROM inbound_events WHERE id = $1`,
      [id],
    );
    return rows[0];
  }
  const replayed = (replayCount: number) => ({
    status: "pending",
    attempts: 0,
    replay_count: replayCount,
    last_error_code: null,
    finished: false,
  });

  async function audits(id: string) {
    const { rows } = await q(
      `SELECT organization_id, actor_user_id, target_type, details FROM audit_events
        WHERE action = 'integration.event_replayed' AND target_id = $1 ORDER BY created_at`,
      [id],
    );
    return rows;
  }

  /** Everything stored about the event: row, attempts and audit entries. */
  async function stored(id: string) {
    const [row, attempts] = [
      await q("SELECT * FROM inbound_events WHERE id = $1", [id]),
      await q("SELECT * FROM inbound_event_attempts WHERE event_id = $1 ORDER BY id", [id]),
    ];
    return { row: row.rows, attempts: attempts.rows, audits: await audits(id) };
  }

  const enrollments = async (o: Org, learner: string) =>
    (
      await q(
        "SELECT id FROM enrollments WHERE organization_id=$1 AND cohort_id=$2 AND user_id=$3",
        [o.id, o.cohort, learner],
      )
    ).rows.length;

  /** The service call; "replayed" or the safe refusal. */
  const replay = (o: Org, eventId: string, shownReplayNo = 0, userId = o.owner) =>
    svc.replayEvent({ user: { id: userId }, org: { id: o.id } }, { eventId, shownReplayNo }).then(
      () => "replayed",
      (e: Error & { code?: string }) => ({ code: e.code, message: e.message }),
    );

  async function expectRefused(id: string, attempt: () => Promise<unknown>, refusal: unknown) {
    const before = await stored(id);
    expect(await attempt()).toEqual(refusal);
    expect(await stored(id)).toEqual(before);
  }

  /** One statement without triggers (setup only). */
  async function raw(sql: string, params: unknown[]) {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      const r = await q(sql, params);
      await q("COMMIT");
      expect(r.rowCount).toBe(1);
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }
  const forceMember = (o: Org, userId: string, change: string | null) =>
    raw(
      change === null
        ? "DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2"
        : `UPDATE memberships SET ${change} WHERE organization_id = $1 AND user_id = $2`,
      [o.id, userId],
    );

  async function beginWeb(c: pg.Client, o: Org, userId = o.owner) {
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
      [userId, o.id],
    );
    await c.query(`SET LOCAL ROLE ${APP_ROLE}`);
  }
  /** An admin function of the web app, e.g. integration_disable, committed. */
  async function web(o: Org, fn: string) {
    await beginWeb(admin, o);
    await q(`SELECT app.${fn}($1, $2)`, [o.id, o.integration]);
    await q("COMMIT");
  }
  const ARCHIVE = "SELECT app.integration_archive($1, $2)";

  const pidOf = (c: unknown) => (c as { processID: number }).processID;

  async function until(what: string, sql: string, params: unknown[]) {
    for (let i = 0; i < 250; i++) {
      if ((await q(sql, params)).rows[0].ok) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`never happened: ${what}`);
  }
  /** Waits until `n` connections of the service really wait for a lock. */
  const serviceWaits = (n = 1) =>
    until(
      `${n} waiting service connection(s)`,
      `SELECT count(*) >= $2::int AS ok FROM pg_stat_activity
        WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0`,
      [APP_NAME, n],
    );
  const waits = (waiting: pg.Client) =>
    until("the lock wait", "SELECT cardinality(pg_blocking_pids($1::int)) > 0 AS ok", [
      pidOf(waiting),
    ]);

  /** A transaction that holds the integration, as an open admin change does. */
  async function holdIntegration(o: Org) {
    const c = await connect();
    await c.query("BEGIN");
    await c.query("SELECT 1 FROM integrations WHERE id = $1 FOR UPDATE", [o.integration]);
    return c;
  }

  /** Runs `action` in place of the service's next statement that matches `pattern`. */
  async function intercept<T>(
    pattern: RegExp,
    action: (send: () => Promise<unknown>, pid: number) => Promise<unknown>,
    work: () => Promise<T>,
  ): Promise<T> {
    const target = pool as unknown as { connect?: () => Promise<{ query?: Query }> };
    const touched: { query?: Query }[] = [];
    const open = target.connect!.bind(pool);
    target.connect = async () => {
      const c = await open();
      const query = c.query!.bind(c);
      touched.push(c);
      c.query = (...args) => {
        const first = args[0] as string | { text: string };
        const sql = typeof first === "string" ? first : first.text;
        const send = () => query(...args);
        return pattern.test(sql) ? action(send, pidOf(c)) : send();
      };
      return c;
    };
    try {
      return await work();
    } finally {
      delete target.connect;
      for (const c of touched) delete c.query;
    }
  }
  const terminate = async (pid: number) => {
    await q("SELECT pg_terminate_backend($1::int)", [pid]);
    await until(
      "the connection ends",
      "SELECT NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1::int) AS ok",
      [pid],
    );
  };

  /** Starts a replay and stops it directly before COMMIT, with all its locks held. */
  async function replayUntilCommit(o: Org, id: string) {
    let reached!: () => void;
    let release!: () => void;
    const atCommit = new Promise<void>((r) => (reached = r));
    const released = new Promise<void>((r) => (release = r));
    const result = intercept(
      /^commit$/,
      async (send) => {
        reached();
        await released;
        return send();
      },
      () => replay(o, id),
    );
    await atCommit;
    return { release, result };
  }

  const runProcessor = () => runEventProcessor({ store, log: silent }, { maxEvents: 1 });
  /** Runs the real processor for exactly this event. */
  async function processEvent(id: string) {
    await q(
      "UPDATE inbound_events SET next_attempt_at = now() - interval '10 years' WHERE id = $1",
      [id],
    );
    return runProcessor();
  }

  // ================================================================================ access
  describe("who may replay", () => {
    it.each(["failed", "dead_lettered"] as const)(
      "T1/T2/T19: owner and admin replay a %s event; exactly one audit entry names them",
      async (status) => {
        const o = await newOrg(`ok-${status.slice(0, 4)}`);
        for (const role of ["owner", "admin"] as const) {
          const id = await addEvent(o, { status, replays: 2 });
          const history = (await stored(id)).attempts;
          expect(await replay(o, id, 2, o[role])).toBe("replayed");
          expect(await event(id)).toEqual(replayed(3));
          expect((await stored(id)).attempts).toEqual(history);
          expect(await audits(id)).toEqual([
            {
              organization_id: o.id,
              actor_user_id: o[role],
              target_type: "inbound_event",
              details: { integrationId: o.integration, source: "web", replayNo: 3 },
            },
          ]);
        }
      },
    );

    it("T3: coordinator, assessor, learner and strangers are refused", async () => {
      const o = await newOrg("denied");
      const other = await newOrg("denied-other");
      const id = await addEvent(o);
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        other.coordinator,
        "assessor",
      ]);
      for (const who of [o.coordinator, other.coordinator, o.learner1, other.owner, randomUUID()]) {
        await expectRefused(id, () => replay(o, id, 0, who), FORBIDDEN);
      }
    });

    it("T4: access that ended after the page check is refused", async () => {
      const o = await newOrg("ended");
      const id = await addEvent(o);
      for (const change of ["status = 'disabled'", "status = 'active', role = 'assessor'", null]) {
        await forceMember(o, o.admin, change);
        await expectRefused(id, () => replay(o, id, 0, o.admin), FORBIDDEN);
      }
    });

    it.each([
      ["disabled", "status = 'disabled'"],
      ["role", "role = 'assessor'"],
      ["removed", null],
    ])("T5: access that ends WHILE the replay waits for a lock (%s)", async (label, change) => {
      const o = await newOrg(`wait-${label}`);
      const id = await addEvent(o);
      const holder = await holdIntegration(o);
      await expectRefused(
        id,
        async () => {
          const result = replay(o, id, 0, o.admin);
          await serviceWaits(); // the database function has already accepted the role
          await forceMember(o, o.admin, change);
          await holder.query("COMMIT");
          return result;
        },
        FORBIDDEN,
      );
    });

    it("T5 control: without the second check the database function alone would replay", async () => {
      const o = await newOrg("wait-control");
      const id = await addEvent(o);
      const holder = await holdIntegration(o);
      const c = await connect();
      await beginWeb(c, o, o.admin);
      const work = c.query("SELECT app.integration_admin_replay($1, $2) AS r", [o.id, id]);
      await waits(c);
      await forceMember(o, o.admin, "status = 'disabled'");
      await holder.query("COMMIT");
      expect((await work).rows[0].r).toBe("pending");
      // A new statement of the SAME transaction sees the membership change (READ COMMITTED).
      const check = `SELECT app.has_org_role($1, ARRAY['owner','admin']::public.member_role[]) AS ok,
                            current_setting('transaction_isolation') AS level`;
      expect((await c.query(check, [o.id])).rows[0]).toEqual({
        ok: false,
        level: "read committed",
      });
      await c.query("ROLLBACK");
    });

    it("the service really runs in one READ COMMITTED transaction", async () => {
      const o = await newOrg("level");
      const id = await addEvent(o);
      const seen: unknown[] = [];
      let pid = 0;
      const result = await intercept(
        /^commit$/,
        async (send, backend) => {
          pid = backend;
          // Not committed yet: other connections still see the old state.
          seen.push(await event(id), await audits(id));
          return send();
        },
        () =>
          intercept(
            /has_org_role/,
            async (send, backend) => {
              seen.push(
                (
                  await q(
                    `SELECT xact_start IS NOT NULL AS open, backend_xid IS NOT NULL AS writing
                       FROM pg_stat_activity WHERE pid = $1::int`,
                    [backend],
                  )
                ).rows[0],
                backend,
              );
              return send();
            },
            () => replay(o, id),
          ),
      );
      expect(result).toBe("replayed");
      expect(seen).toEqual([
        { open: true, writing: true },
        pid,
        expect.objectContaining({ status: "failed", replay_count: 0 }),
        [],
      ]);
      const begins: string[] = [];
      await intercept(
        /^begin/,
        (send) => {
          begins.push("begin isolation level");
          return send();
        },
        () =>
          intercept(
            /^begin isolation level read committed read write$/,
            (send) => {
              begins.push("read committed");
              return send();
            },
            () => replay(o, id),
          ),
      );
      expect(begins).toEqual(["read committed", "begin isolation level"]);
    });

    it("T6: a suspended organization; also when it is suspended during the wait", async () => {
      const o = await newOrg("suspended");
      const id = await addEvent(o);
      const set = (status: string) =>
        q("UPDATE organizations SET status = $2::organization_status WHERE id = $1", [
          o.id,
          status,
        ]);
      await set("suspended");
      await expectRefused(id, () => replay(o, id), FORBIDDEN);
      await set("active");

      const holder = await holdIntegration(o);
      await expectRefused(
        id,
        async () => {
          const result = replay(o, id);
          await serviceWaits();
          await set("suspended");
          await holder.query("COMMIT");
          return result;
        },
        { code: "FORBIDDEN", message: "This organization is suspended." },
      );
      await set("active");
      expect(await replay(o, id)).toBe("replayed");
    });

    it("T7: another organization's event looks exactly like an invented one", async () => {
      const [a, b] = [await newOrg("tenant-a"), await newOrg("tenant-b")];
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')", [
        b.id,
        a.admin,
      ]);
      const foreign = await addEvent(b);
      await expectRefused(foreign, () => replay(a, foreign), NOT_FOUND);
      expect(await replay(a, randomUUID())).toEqual(NOT_FOUND);
      // A manager of both organizations: only in the event's own organization.
      await expectRefused(foreign, () => replay(a, foreign, 0, a.admin), NOT_FOUND);
      expect(await replay(b, foreign, 0, a.admin)).toBe("replayed");
      expect((await audits(foreign)).map((x) => x.organization_id)).toEqual([b.id]);
    });
  });

  // =========================================================================== eligibility
  describe("which events", () => {
    it("T8: succeeded, pending, processing and retrying are refused", async () => {
      const o = await newOrg("status");
      for (const status of ["succeeded", "pending", "processing", "retrying"] as const) {
        const id = await addEvent(o, { status });
        await expectRefused(id, () => replay(o, id), NOT_REPLAYABLE);
      }
    });

    it("T9: disabled is refused, enabled again is allowed, archived is refused", async () => {
      const o = await newOrg("intstate");
      const [first, second] = [await addEvent(o), await addEvent(o)];
      await web(o, "integration_disable");
      await expectRefused(first, () => replay(o, first), INACTIVE);
      await web(o, "integration_enable");
      expect(await replay(o, first)).toBe("replayed");
      await web(o, "integration_archive");
      await expectRefused(second, () => replay(o, second), INACTIVE);
    });

    it("T10: deleted data is refused; an old event with its data is allowed", async () => {
      const o = await newOrg("payload");
      const purged = await addEvent(o, { purged: true, finishedDaysAgo: 31 });
      await expectRefused(
        purged,
        () => replay(o, purged),
        rule("The details of this event were deleted, so it cannot be replayed."),
      );
      const old = await addEvent(o, { finishedDaysAgo: 40 });
      expect(await replay(o, old)).toBe("replayed");
    });

    it("T11: replay number 100 is the last one", async () => {
      const o = await newOrg("limit");
      const id = await addEvent(o, { replays: 99 });
      expect(await replay(o, id, 99)).toBe("replayed");
      expect(await event(id)).toEqual(replayed(100));
      const full = await addEvent(o, { replays: 100 });
      await expectRefused(
        full,
        () => replay(o, full, 100),
        rule("This event was already replayed 100 times and cannot be replayed again."),
      );
    });

    it("T12: removed permission, removed event type, invalid acting member", async () => {
      const o = await newOrg("config");
      const id = await addEvent(o);
      const set = (column: string, value: unknown) =>
        q(`UPDATE integrations SET ${column} = $2 WHERE id = $1`, [o.integration, value]);
      const before = (
        await q("SELECT scopes, allowed_event_types FROM integrations WHERE id = $1", [
          o.integration,
        ])
      ).rows[0];

      await set("scopes", ["events.read"]);
      await expectRefused(
        id,
        () => replay(o, id),
        rule("The integration no longer has the permission for this event."),
      );
      await set("scopes", before.scopes);
      await set("allowed_event_types", ["ping"]);
      await expectRefused(
        id,
        () => replay(o, id),
        rule("The integration no longer accepts this type of event."),
      );
      await set("allowed_event_types", before.allowed_event_types);
      await set("acting_user_id", o.learner1);
      await expectRefused(
        id,
        () => replay(o, id),
        rule(
          "The member this integration acts for no longer has access. Choose another member first.",
        ),
      );
      await set("acting_user_id", o.owner);
      expect(await replay(o, id)).toBe("replayed");
    });
  });

  // =========================================================================== concurrency
  describe("at the same time", () => {
    it.each([2, 8])("T13: %i replays at once: exactly one succeeds", async (n) => {
      const o = await newOrg(`many${n}`);
      const id = await addEvent(o);
      const holder = await connect();
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM inbound_events WHERE id = $1 FOR UPDATE", [id]);
      const work = Promise.all(
        Array.from({ length: n }, (_, i) => replay(o, id, 0, i % 2 ? o.admin : o.owner)),
      );
      await serviceWaits(n); // all of them are past the first checks and wait
      await holder.query("COMMIT");
      const results = await work;
      expect(results.filter((r) => r === "replayed")).toHaveLength(1);
      expect(results.filter((r) => r !== "replayed")).toEqual(Array(n - 1).fill(NOT_REPLAYABLE));
      expect(await event(id)).toEqual(replayed(1));
      expect(await audits(id)).toHaveLength(1);
    });

    it("T14: an old page is refused after the event was replayed and failed again", async () => {
      const o = await newOrg("stale");
      const id = await addEvent(o, { learner: randomUUID() }); // unknown learner: fails again
      expect(await replay(o, id, 0, o.admin)).toBe("replayed");
      expect(await processEvent(id)).toMatchObject({ claimed: 1 });
      expect(await event(id)).toMatchObject({ status: "failed", replay_count: 1 });
      await expectRefused(id, () => replay(o, id, 0), STALE);
      await expectRefused(id, () => replay(o, id, 2), STALE); // an invented number
      expect(await replay(o, id, 1)).toBe("replayed");
      expect((await audits(id)).map((a) => a.details.replayNo)).toEqual([1, 2]);
    });

    it("T14: also when the event changes while the replay already waits for it", async () => {
      const o = await newOrg("stale-wait");
      const id = await addEvent(o);
      const holder = await connect();
      await holder.query("BEGIN");
      // What a replay followed by another failure leaves behind.
      await holder.query(
        "UPDATE inbound_events SET replay_count = 1, completed_at = now() WHERE id = $1",
        [id],
      );
      const result = replay(o, id, 0);
      await serviceWaits();
      await holder.query("COMMIT");
      const after = await stored(id);
      expect(await result).toEqual(STALE);
      expect(await stored(id)).toEqual(after);
      expect(await event(id)).toMatchObject({ status: "failed", replay_count: 1 });
      expect(await audits(id)).toEqual([]);
    });

    it("T15: archive first: the replay waits and is refused", async () => {
      const o = await newOrg("arch-first");
      const id = await addEvent(o);
      const archiver = await connect();
      await beginWeb(archiver, o);
      await archiver.query(ARCHIVE, [o.id, o.integration]);
      await expectRefused(
        id,
        async () => {
          const result = replay(o, id);
          await serviceWaits();
          await archiver.query("COMMIT");
          return result;
        },
        INACTIVE,
      );
    });

    it("T15: replay first: the archive waits and then ends the event", async () => {
      const o = await newOrg("replay-first");
      const id = await addEvent(o);
      const { release, result } = await replayUntilCommit(o, id);
      const archiver = await connect();
      await beginWeb(archiver, o);
      const archiving = archiver.query(ARCHIVE, [o.id, o.integration]);
      await waits(archiver);
      release();
      expect(await result).toBe("replayed");
      await archiving;
      await archiver.query("COMMIT");
      expect(await event(id)).toMatchObject({
        status: "failed",
        replay_count: 1,
        last_error_code: "integration_archived",
      });
    });

    it("T16: the processor leaves an open replay alone, then handles the event once", async () => {
      const o = await newOrg("processor");
      const id = await addEvent(o);
      const { release, result } = await replayUntilCommit(o, id);
      await runProcessor();
      expect(await event(id)).toMatchObject({ status: "failed", replay_count: 0 });
      release();
      expect(await result).toBe("replayed");
      expect(await processEvent(id)).toMatchObject({ claimed: 1, succeeded: 1 });
      expect(await event(id)).toMatchObject({ status: "succeeded", replay_count: 1 });
      expect(await enrollments(o, o.learner2)).toBe(1);
      await expectRefused(id, () => replay(o, id, 1), NOT_REPLAYABLE);
      await runProcessor();
      expect(await enrollments(o, o.learner2)).toBe(1);
    });

    it("T16: a learner who is already enrolled is not enrolled twice", async () => {
      const o = await newOrg("already");
      const id = await addEvent(o, { learner: o.learner1 });
      expect(await enrollments(o, o.learner1)).toBe(1);
      expect(await replay(o, id)).toBe("replayed");
      expect(await processEvent(id)).toMatchObject({ succeeded: 1 });
      const { rows } = await q(
        "SELECT result_ref ->> 'outcome' AS o FROM inbound_events WHERE id = $1",
        [id],
      );
      expect(rows[0].o).toBe("already_enrolled");
      expect(await enrollments(o, o.learner1)).toBe(1);
    });

    it("T17: a lock held longer than the statement timeout: refused, nothing changed", async () => {
      const o = await newOrg("timeout");
      const id = await addEvent(o);
      const holder = await holdIntegration(o);
      await expectRefused(id, () => replay(o, id), {
        code: "CONFLICT",
        message: "The event is being changed right now. Nothing was replayed. Please try again.",
      });
      await holder.query("ROLLBACK");
      expect(await replay(o, id)).toBe("replayed");
    }, 25_000);
  });

  // ============================================================================== failures
  describe("failure after the database function", () => {
    it("T18: an error before COMMIT undoes the replay and its audit entry", async () => {
      const o = await newOrg("rollback");
      const id = await addEvent(o);
      await expectRefused(
        id,
        () =>
          intercept(
            /has_org_role/,
            async () => {
              throw new Error("SECRETMARK injected");
            },
            () => replay(o, id),
          ),
        { code: "INTERNAL", message: "Something went wrong. Please try again." },
      );
      expect(await replay(o, id)).toBe("replayed"); // no lock or connection is left behind
    });

    it("T18: the connection is lost before COMMIT arrives: not saved, and not claimed", async () => {
      const o = await newOrg("lost-before");
      const id = await addEvent(o);
      await expectRefused(
        id,
        () =>
          intercept(
            /^commit$/,
            async (send, pid) => {
              await terminate(pid);
              return send();
            },
            () => replay(o, id),
          ),
        UNCONFIRMED,
      );
    });

    it("T18: the connection is lost after COMMIT: saved, the same honest message", async () => {
      const o = await newOrg("lost-after");
      const id = await addEvent(o);
      const result = await intercept(
        /^commit$/,
        async (send, pid) => {
          await send();
          await terminate(pid);
          throw new Error("Connection terminated unexpectedly");
        },
        () => replay(o, id),
      );
      expect(result).toEqual(UNCONFIRMED);
      expect(await event(id)).toEqual(replayed(1));
      expect(await audits(id)).toHaveLength(1);
      // Trying again is safe, as the message invites to.
      await expectRefused(id, () => replay(o, id, 0), NOT_REPLAYABLE);
    });

    it("T19: no identifier, payload, claim token or database word in an answer or a log", async () => {
      const o = await newOrg("hidden");
      const processing = await addEvent(o, { status: "processing" });
      const failed = await addEvent(o);
      const { claim_token: token } = (
        await q("SELECT claim_token FROM inbound_events WHERE id = $1", [processing])
      ).rows[0];
      const { result, text } = await logs.captureLogs(async () => [
        await replay(o, processing),
        await replay(o, failed, 0, o.learner1),
        await intercept(
          /has_org_role/,
          async () => {
            throw new Error(`SECRETMARK ${o.learner2}`);
          },
          () => replay(o, failed),
        ),
        await replay(o, failed),
      ]);
      expect(result.at(-1)).toBe("replayed");
      expect(text).toContain("Event replay failed"); // the capture works
      for (const hidden of [
        token,
        o.learner2,
        o.cohort,
        "SECRETMARK",
        "event_not_replayable",
        "integration_admin_replay",
      ]) {
        expect(hidden).toBeTruthy();
        expect(`${JSON.stringify(result)} ${text}`).not.toContain(hidden);
      }
    });
  });
});
