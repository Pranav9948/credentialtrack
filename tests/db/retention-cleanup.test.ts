import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runRetentionCleanup } from "@/server/integrations/processor/local";
import {
  CLEANUP_BATCH_LIMIT,
  createPgProcessorStore,
  type CleanupCounts,
  type CleanupStore,
  type ProcessorPool,
} from "@/server/integrations/processor/store";
import { APP_ROLE, INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.6 Gate 5: the retention clean-up through the real store and the real local command, on
 * real PostgreSQL with COMMITTED synthetic data.
 *
 * The clean-up works across EVERY organization, so this file refuses any database except
 * credentialtrack_test and holds the processor queue lock. The processor role has no login:
 * connections switch to it for their own session only (SET ROLE, or the connection option
 * `role`). No role, password or login is changed.
 */
const PROCESSOR = INTEGRATION_ROLES.processor;
const TEST_DATABASE = "credentialtrack_test";
const MARK = "KEEP-OUT-OF-LOGS";
const NOTHING: CleanupCounts = {
  payloadsPurged: 0,
  eventsDeleted: 0,
  idempotencyKeysDeleted: 0,
  secretsRetired: 0,
};

describe.skipIf(!hasTestDatabase)("Stage 13.6 retention clean-up (real PostgreSQL)", () => {
  let releaseQueueLock: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  let store: CleanupStore;
  const pools: pg.Pool[] = [];
  const orgs: Org[] = [];

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    const { rows } = await q("SELECT current_database() AS db");
    if (rows[0].db !== TEST_DATABASE) throw new Error(`Refusing to run outside ${TEST_DATABASE}`);
    store = createPgProcessorStore(pool());
  });

  // Nothing old may be left by an earlier test, so every count below is exact.
  beforeEach(async () => {
    for (;;) {
      const counts = await store.cleanup();
      if (Object.values(counts).every((n) => n === 0)) break;
    }
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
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

  function pool(settings: pg.PoolConfig = {}): ProcessorPool {
    const p = new pg.Pool({ connectionString: TEST_DB.admin, max: 1, ...settings });
    p.on("connect", (c) => void c.query(`SET ROLE ${PROCESSOR}`).catch(() => undefined));
    pools.push(p);
    return p as unknown as ProcessorPool;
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

  /** `n` events with one attempt each, finished `days` ago (or still retrying). */
  async function addEvents(o: Org, n: number, days: number, status = "failed"): Promise<string[]> {
    const { rows } = await q(
      `INSERT INTO inbound_events (organization_id, integration_id, delivery_id, event_type, payload,
                                   payload_sha256, status, attempts, completed_at, next_attempt_at)
       SELECT $1, $2, gen_random_uuid()::text, 'enrollment.requested', $3::jsonb, $4,
              $6::inbound_event_status, 1,
              CASE WHEN $6 <> 'retrying' THEN now() - make_interval(days => $7) END,
              now() + interval '1 day'
         FROM generate_series(1, $5::int) RETURNING id`,
      [
        o.id,
        o.integration,
        JSON.stringify({ cohortId: o.cohort, learnerId: o.learner2, externalReference: MARK }),
        "a".repeat(64),
        n,
        status,
        days,
      ],
    );
    const ids = rows.map((r) => r.id as string);
    await q(
      `INSERT INTO inbound_event_attempts (organization_id, event_id, attempt_no, finished_at,
                                           outcome, error_code)
       SELECT $1, e, 1, now(), 'permanent_error', 'internal' FROM unnest($2::uuid[]) AS e`,
      [o.id, ids],
    );
    return ids;
  }

  async function addKeys(o: Org, n: number, expires: string, key = `${MARK}-${randomUUID()}`) {
    await q(
      `INSERT INTO api_idempotency_keys (organization_id, integration_id, key, method_path,
                                         request_sha256, expires_at)
       SELECT $1, $2, $3 || '-' || i, 'POST /v1/enrollments', $4, now() + $5::interval
         FROM generate_series(1, $6::int) AS i`,
      [o.id, o.integration, key, "b".repeat(64), expires, n],
    );
  }

  const retireSecret = (o: Org, at: string) =>
    q(
      `UPDATE integration_signing_secrets SET status = 'retiring', retire_at = now() + $2::interval
        WHERE id = $1`,
      [o.secret, at],
    );

  /** What is still stored for one organization. */
  async function stored(o: Org) {
    const { rows } = await q(
      `SELECT (SELECT count(*)::int FROM inbound_events WHERE organization_id = $1) AS events,
              (SELECT count(*)::int FROM inbound_events
                WHERE organization_id = $1 AND payload IS NOT NULL) AS payloads,
              (SELECT count(*)::int FROM inbound_event_attempts WHERE organization_id = $1) AS attempts,
              (SELECT count(*)::int FROM api_idempotency_keys WHERE organization_id = $1) AS keys,
              (SELECT status || ':' || (ciphertext IS NOT NULL)
                 FROM integration_signing_secrets WHERE id = $2) AS secret`,
      [o.id, o.secret],
    );
    return rows[0];
  }

  /** One of everything that is due, next to one of everything that must stay. */
  async function fill(o: Org) {
    await addEvents(o, 1, 29);
    await addEvents(o, 2, 31, "succeeded");
    await addEvents(o, 1, 179, "dead_lettered");
    await addEvents(o, 1, 181);
    await addEvents(o, 1, 0, "retrying");
    await addKeys(o, 2, "-1 minute");
    await addKeys(o, 1, "1 hour");
    await retireSecret(o, "-1 minute");
  }
  // Purged: 31, 31, 179 and 181 days. The 181-day event is then also deleted.
  const FILLED: CleanupCounts = {
    payloadsPurged: 4,
    eventsDeleted: 1,
    idempotencyKeysDeleted: 2,
    secretsRetired: 1,
  };
  const REMAINING = { events: 5, payloads: 2, attempts: 5, keys: 1, secret: "revoked:false" };

  /** The REAL local command in its own process. `role` is a setting of that connection only. */
  async function command(args: string[], connection: string | undefined, role?: string) {
    const url = new URL(connection!);
    if (url.pathname !== `/${TEST_DATABASE}`) throw new Error("not the test database");
    if (role) url.searchParams.set("options", `-c role=${role}`);
    const child = spawn(
      process.execPath,
      [
        "--conditions=react-server",
        "--experimental-transform-types",
        "--no-warnings",
        "--import",
        "./scripts/lib/register-src-hooks.mjs",
        "scripts/integrations/event-processor.mts",
        ...args,
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          NODE_OPTIONS: "",
          INTEGRATIONS_PROCESSOR_DATABASE_URL: url.toString(),
        },
      },
    );
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    return { code, output };
  }

  // =============================================================== what one clean-up removes
  it("removes every category in all organizations, counts it, and keeps everything younger", async () => {
    const [a, b] = [await newOrg("cleana"), await newOrg("cleanb")];
    await fill(a);
    await fill(b);
    const c = await newOrg("cleanc"); // nothing due: a secret that is still in its overlap
    await addKeys(c, 1, "1 hour");
    await retireSecret(c, "1 hour");

    expect(await store.cleanup()).toEqual({
      payloadsPurged: 2 * FILLED.payloadsPurged,
      eventsDeleted: 2 * FILLED.eventsDeleted,
      idempotencyKeysDeleted: 2 * FILLED.idempotencyKeysDeleted,
      secretsRetired: 2 * FILLED.secretsRetired,
    });
    expect(await stored(a)).toEqual(REMAINING);
    expect(await stored(b)).toEqual(REMAINING);
    expect(await stored(c)).toEqual({
      events: 0,
      payloads: 0,
      attempts: 0,
      keys: 1,
      secret: "retiring:true",
    });
    expect(await store.cleanup()).toEqual(NOTHING);
  });

  it("the SQL function returns exactly the four categories that are reported", async () => {
    await q("BEGIN");
    try {
      const { rows } = await q("SELECT app.processor_retention_cleanup() AS r");
      expect(Object.keys(rows[0].r).sort()).toEqual(Object.keys(NOTHING).sort());
    } finally {
      await q("ROLLBACK");
    }
  });

  it(`one call removes at most ${CLEANUP_BATCH_LIMIT} payloads and events; keys have no limit`, async () => {
    const o = await newOrg("cleanlimit");
    const n = CLEANUP_BATCH_LIMIT + 1;
    const ids = await addEvents(o, n, 40);
    await addKeys(o, n, "-1 minute");
    const lines: { level: string; fields: Record<string, unknown> }[] = [];
    const log = {
      info: (fields: Record<string, unknown>) => void lines.push({ level: "info", fields }),
      warn: (fields: Record<string, unknown>) => void lines.push({ level: "warn", fields }),
      error: (fields: Record<string, unknown>) => void lines.push({ level: "error", fields }),
    };

    expect(await runRetentionCleanup({ store, log })).toBe(true);
    expect(lines).toEqual([
      {
        level: "info",
        fields: { ...NOTHING, payloadsPurged: CLEANUP_BATCH_LIMIT, idempotencyKeysDeleted: n },
      },
      { level: "warn", fields: { batchLimit: CLEANUP_BATCH_LIMIT, atLimit: ["payloadsPurged"] } },
    ]);
    expect(await stored(o)).toMatchObject({ events: n, payloads: 1, keys: 0 });
    expect(await store.cleanup()).toEqual({ ...NOTHING, payloadsPurged: 1 });

    await q(
      "UPDATE inbound_events SET completed_at = now() - interval '200 days' WHERE id = ANY($1)",
      [ids],
    );
    expect(await store.cleanup()).toEqual({ ...NOTHING, eventsDeleted: CLEANUP_BATCH_LIMIT });
    expect(await stored(o)).toMatchObject({ events: 1, attempts: 1 });
    expect(await store.cleanup()).toEqual({ ...NOTHING, eventsDeleted: 1 });
  }, 60_000);

  // ============================================================================ concurrency
  describe("at the same moment as a replay", () => {
    /** An open, uncommitted web replay on its own connection. */
    async function openReplay(o: Org, eventId: string) {
      const c = new pg.Client({ connectionString: TEST_DB.admin });
      await c.connect();
      await c.query("BEGIN");
      await c.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [o.owner, o.id],
      );
      await c.query(`SET LOCAL ROLE ${APP_ROLE}`);
      await c.query("SELECT app.integration_admin_replay($1, $2)", [o.id, eventId]);
      return c;
    }

    async function waitUntilBlockedBy(holder: pg.Client) {
      const pid = (holder as unknown as { processID: number }).processID;
      for (let i = 0; i < 200; i++) {
        const { rows } = await q(
          "SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))",
          [pid],
        );
        if (rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("the expected lock wait never happened");
    }

    it.each([40, 200])(
      "waits, keeps the replayed event (%i days old), and still removes the others",
      async (days) => {
        const o = await newOrg(`cleanrace${days}`);
        const [replayed] = await addEvents(o, 1, days);
        await addEvents(o, 1, 200);
        const replayer = await openReplay(o, replayed);
        try {
          const cleaning = store.cleanup();
          await waitUntilBlockedBy(replayer);
          await replayer.query("COMMIT");
          expect(await cleaning).toEqual({ ...NOTHING, payloadsPurged: 1, eventsDeleted: 1 });
        } finally {
          await replayer.end();
        }
        const { rows } = await q(
          `SELECT id, status::text, payload IS NOT NULL AS payload FROM inbound_events
            WHERE organization_id = $1`,
          [o.id],
        );
        expect(rows).toEqual([{ id: replayed, status: "pending", payload: true }]);
      },
    );

    it("a wait that ends in the statement timeout removes nothing at all", async () => {
      const o = await newOrg("cleantimeout");
      const [locked] = await addEvents(o, 1, 200);
      await addEvents(o, 3, 200);
      await addKeys(o, 1, "-1 minute");
      const before = await stored(o);
      const replayer = await openReplay(o, locked);
      try {
        const impatient = createPgProcessorStore(pool({ statement_timeout: 500 }));
        await expect(impatient.cleanup()).rejects.toMatchObject({ code: "57014" });
        await replayer.query("ROLLBACK");
      } finally {
        await replayer.end();
      }
      expect(await stored(o)).toEqual(before);
    });
  });

  // ====================================================================== the real command
  describe("npm run integrations:processor -- --cleanup", () => {
    it("runs once as the processor role and prints counts only", async () => {
      const o = await newOrg("cleancommand");
      await fill(o);
      const { code, output } = await command(["--cleanup"], TEST_DB.admin, PROCESSOR);
      const lines = output.trim().split(/\r?\n/);
      expect(lines).toHaveLength(1);
      const { time, ...line } = JSON.parse(lines[0]);
      expect(Date.parse(time)).not.toBeNaN();
      expect(line).toEqual({ level: "info", msg: "Retention clean-up finished", ...FILLED });
      expect(code).toBe(0);
      expect(await stored(o)).toEqual(REMAINING);
      for (const hidden of [MARK, o.id, o.integration, o.secret, o.learner2, o.cohort]) {
        expect(output).not.toContain(hidden);
      }
    }, 30_000);

    it("refuses the web role and a combination with another option; nothing is removed", async () => {
      const o = await newOrg("cleanrefused");
      await fill(o);
      const before = await stored(o);

      const wrongRole = await command(["--cleanup"], TEST_DB.app);
      expect(wrongRole.code).toBe(2);
      expect(wrongRole.output).toContain("must use the processor database role");

      for (const other of ["--once", "--loop"]) {
        const combined = await command(["--cleanup", other], TEST_DB.admin, PROCESSOR);
        expect(combined.code).toBe(2);
        expect(combined.output).toContain("--cleanup cannot be combined with another option");
      }
      for (const url of [TEST_DB.app, TEST_DB.admin]) {
        expect(wrongRole.output).not.toContain(new URL(url!).password);
      }
      expect(await stored(o)).toEqual(before);
    }, 60_000);
  });
});
