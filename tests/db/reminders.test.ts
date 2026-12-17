import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgReminderStore, runReminders, toReminderCounts } from "@/server/reminders/worker";
import { APP_ROLE, INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireExpiryJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 15: in-app reminders (drizzle/0058_reminders.sql) on real PostgreSQL.
 *
 * The job works across EVERY organization. So each test runs in ONE transaction that is rolled back,
 * where now() stands still and exact limits can be tested. Only the tests with two connections
 * commit, and they create reminders of their own organization only. The file holds the expiry job
 * lock, because other files with that lock commit certificates that are due.
 */
describe.skipIf(!hasTestDatabase)("reminders (real PostgreSQL)", () => {
  let release: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  const committed: Org[] = [];
  const q = (sql: string, params: unknown[] = [], db = admin) => db.query(sql, params);

  beforeAll(async () => {
    release = await acquireExpiryJobLock();
  }, 120_000);
  beforeAll(async () => {
    admin = await connect();
  });
  afterAll(async () => {
    for (const o of committed) {
      await q("DELETE FROM organizations WHERE id = $1", [o.id]);
      await q("DELETE FROM users WHERE id = ANY($1)", [
        [o.owner, o.admin, o.coordinator, o.learner1, o.learner2],
      ]);
    }
    await admin?.end();
    await release?.();
  });

  async function connect() {
    const c = new pg.Client({ connectionString: TEST_DB.admin });
    await c.connect();
    return c;
  }

  /** The job's call, as the application role. */
  async function run(batchSize = 1000, db = admin) {
    await q(`SET LOCAL ROLE ${APP_ROLE}`, [], db);
    try {
      const { rows } = await q("SELECT * FROM app.create_due_reminders($1)", [batchSize], db);
      return toReminderCounts(rows[0]);
    } finally {
      await q("RESET ROLE", [], db).catch(() => undefined); // the transaction may have failed
    }
  }
  /** A fixture change without the guard triggers. */
  async function force(sql: string, params: unknown[]) {
    await q("SET LOCAL session_replication_role = replica");
    await q(sql, params);
    await q("SET LOCAL session_replication_role = origin");
  }
  const certificate = (o: Org, expires: string) =>
    force(`UPDATE certificates SET expires_at = ${expires} WHERE id = $1`, [o.certificate]);
  /** The open cohort's last day, counted from today in UTC. Learner 1 is enrolled in it. */
  const lastDay = (o: Org, days: number) =>
    force(
      `UPDATE cohorts SET start_date = '2020-01-01', end_date = (now() AT TIME ZONE 'UTC')::date + $2::int
        WHERE id = $1`,
      [o.cohort, days],
    );
  interface Row {
    user_id: string;
    kind: string;
    title: string;
    key: string;
    read_at: Date | null;
  }
  /** The reminders of an organization; ids in the key are left out. */
  const reminders = async (o: Org) =>
    (
      await q(
        `SELECT user_id, kind::text, title, read_at,
                regexp_replace(reminder_key, ':[0-9a-f-]{36}:', ':') AS key
           FROM notifications WHERE organization_id = $1 AND reminder_key IS NOT NULL
          ORDER BY created_at, reminder_key`,
        [o.id],
      )
    ).rows as Row[];
  const keys = async (o: Org) => (await reminders(o)).map((r) => r.key);
  const audits = async (o: Org) =>
    (
      await q(
        "SELECT actor_user_id, target_type, target_id, details FROM audit_events WHERE organization_id = $1 AND action = 'reminders.created'",
        [o.id],
      )
    ).rows;

  describe("in one transaction", () => {
    let o: Org;
    beforeEach(async () => {
      await q("BEGIN");
      o = await new Session(admin).createOrg("rem"); // nothing is due: 30 days, 1 year
    });
    afterEach(async () => {
      await q("ROLLBACK");
    });

    it.each([
      ["now() + interval '2160 hours 1 microsecond'", []],
      ["now() + interval '2160 hours'", ["certificate:90"]],
      ["now() + interval '1440 hours 1 microsecond'", ["certificate:90"]],
      ["now() + interval '1440 hours'", ["certificate:60"]],
      ["now() + interval '720 hours 1 microsecond'", ["certificate:60"]],
      ["now() + interval '720 hours'", ["certificate:30"]],
      ["now() + interval '1 microsecond'", ["certificate:30"]],
      ["now()", ["certificate:expired"]],
      ["now() - interval '7 days' + interval '1 microsecond'", ["certificate:expired"]],
      ["now() - interval '7 days'", []],
      ["NULL", []],
    ])("certificate that expires at %s", async (expires, expected) => {
      await certificate(o, expires);
      await run();
      expect(await keys(o)).toEqual(expected);
    });

    it("the text names the certificate and the day in UTC, and no person", async () => {
      await certificate(o, "now() + interval '20 days'");
      await run();
      const [r, ...more] = await reminders(o);
      expect(more).toEqual([]);
      const day = await q(
        "SELECT to_char((now() + interval '20 days') AT TIME ZONE 'UTC', 'FMDD FMMonth YYYY') AS d",
      );
      expect(r).toMatchObject({
        user_id: o.learner1,
        kind: "certificate_expiry",
        title: `Your certificate "Certificate" expires on ${day.rows[0].d}`,
        read_at: null,
      });
      expect(r.title).toMatch(/ \d{1,2} [A-Z][a-z]+ \d{4}$/);
    });

    it("runs again without a second copy; each later window is one new reminder", async () => {
      await certificate(o, "now() + interval '80 days'");
      await run();
      await run();
      expect(await keys(o)).toEqual(["certificate:90"]);
      await certificate(o, "now() + interval '50 days'");
      await run();
      // The 30-day window was missed completely (no run for a month): only the current one counts.
      await certificate(o, "now() - interval '1 day'");
      await run();
      await run();
      expect((await keys(o)).sort()).toEqual([
        "certificate:60",
        "certificate:90",
        "certificate:expired",
      ]);
      expect((await reminders(o)).at(-1)!.title).toContain(" expired on ");
    });

    it("no reminder for a revoked certificate or one that a later certificate replaces", async () => {
      await certificate(o, "now() + interval '20 days'");
      await q("SAVEPOINT s");
      await force(
        `UPDATE certificates SET status = 'revoked', revoked_at = now(), revocation_reason = 'Test revocation'
          WHERE id = $1`,
        [o.certificate],
      );
      await run();
      expect(await keys(o)).toEqual([]);
      await q("ROLLBACK TO s");

      const copy = (id: string, expires: string, program: string) =>
        force(
          `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
             certificate_number, verification_code, title, issued_at, expires_at, requirements_snapshot)
           SELECT $2, organization_id, gen_random_uuid(), learner_user_id, $3,
                  app.new_certificate_number(now()), app.new_certificate_code(), 'Newer', issued_at,
                  ${expires}, requirements_snapshot FROM certificates WHERE id = $1`,
          [o.certificate, id, program],
        );
      const id = "00000000-0000-4000-8000-0000000c0de1";
      await q("SAVEPOINT s");
      await copy(id, "NULL", o.program);
      await run();
      expect(await keys(o)).toEqual([]);
      await q("ROLLBACK TO s");
      // A certificate of ANOTHER program does not replace it.
      await copy(id, "now() + interval '2 years'", o.archivedProgram);
      await run();
      expect(await keys(o)).toEqual(["certificate:30"]);
    });

    it.each([
      [-1, 0],
      [0, 1],
      [1, 1],
      [14, 1],
      [15, 0],
    ])("cohort whose last day is in %i days: %i reminder(s)", async (days, expected) => {
      await lastDay(o, days);
      await run();
      const list = await reminders(o);
      expect(list).toHaveLength(expected);
      if (expected) {
        expect(list[0]).toMatchObject({ user_id: o.learner1, kind: "cohort_ending" });
        expect(list[0].title).toMatch(/^Your cohort "Open" ends on \d{1,2} [A-Z][a-z]+ \d{4}$/);
      }
    });

    it.each(["Pacific/Kiritimati", "Pacific/Pago_Pago", "Australia/Sydney"])(
      "counts days in UTC, whatever the connection's time zone is: %s",
      async (zone) => {
        await certificate(o, "now() + interval '20 days'");
        await lastDay(o, 14);
        await q("SAVEPOINT s");
        await q("SET LOCAL TIME ZONE 'UTC'");
        await run();
        const expected = await reminders(o);
        expect(expected).toHaveLength(2);
        await q("ROLLBACK TO s");
        await q(`SET LOCAL TIME ZONE '${zone}'`);
        await run();
        expect(await reminders(o)).toEqual(expected);
      },
    );

    it.each([
      ["planned cohort", "UPDATE cohorts SET status = 'planned' WHERE id = $1", "cohort"],
      ["completed cohort", "UPDATE cohorts SET status = 'completed' WHERE id = $1", "cohort"],
      ["cancelled cohort", "UPDATE cohorts SET status = 'cancelled' WHERE id = $1", "cohort"],
      ["archived program", "UPDATE programs SET status = 'archived' WHERE id = $1", "program"],
      [
        "withdrawn enrollment",
        "UPDATE enrollments SET status = 'withdrawn', withdrawn_at = now(), withdrawal_reason = 'staff' WHERE id = $1",
        "enrollment",
      ],
      [
        "completed enrollment",
        "UPDATE enrollments SET status = 'completed', completed_at = now() WHERE id = $1",
        "enrollment",
      ],
    ] as const)("no cohort reminder: %s", async (_name, sql, what) => {
      await lastDay(o, 5);
      await force(sql, [o[what]]);
      await run();
      expect(await keys(o)).toEqual([]);
    });

    it("a new last day is a new reminder; the old day again is not", async () => {
      await lastDay(o, 10);
      await run();
      await lastDay(o, 12);
      await run();
      expect(await keys(o)).toHaveLength(2);
      await lastDay(o, 10);
      await run();
      expect(await keys(o)).toHaveLength(2);
    });

    it.each([
      ["disabled member", "UPDATE memberships SET status = 'disabled' WHERE user_id = $1"],
      ["no longer a learner", "UPDATE memberships SET role = 'assessor' WHERE user_id = $1"],
      [
        "left and joined again after the enrollment",
        "UPDATE memberships SET created_at = now() + interval '1 second' WHERE user_id = $1",
      ],
      [
        "suspended organization",
        "UPDATE organizations SET status = 'suspended' WHERE id = (SELECT organization_id FROM memberships WHERE user_id = $1)",
      ],
    ])("nobody is reminded who cannot open the page: %s", async (_name, sql) => {
      await certificate(o, "now() + interval '20 days'");
      await lastDay(o, 5);
      await q("SAVEPOINT s");
      await force(sql, [o.learner1]);
      await run();
      expect(await keys(o)).toEqual([]);
      await q("ROLLBACK TO s");
      await run(); // the same data without the change
      expect(await keys(o)).toHaveLength(2);
    });

    it("small batches miss nothing, through the real runner", async () => {
      await certificate(o, "now() + interval '20 days'");
      await lastDay(o, 5);
      const other = await new Session(admin).createOrg("rem2");
      await lastDay(other, 5);
      await q(`SET LOCAL ROLE ${APP_ROLE}`);
      const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
      const store = createPgReminderStore(admin as never);
      const result = await runReminders({ store, log }, { batchSize: 1 });
      await q("RESET ROLE");
      expect(result).toMatchObject({ stopped: "done", skipped: 0, batches: result.created + 1 });
      expect(await keys(o)).toHaveLength(2);
      expect(await keys(other)).toHaveLength(1);
      for (const bad of [0, 1001, null]) {
        await q("SAVEPOINT s");
        await expect(run(bad as number)).rejects.toMatchObject({ code: "22023" });
        await q("ROLLBACK TO s");
      }
    });

    it("writes one audit entry per organization and run, with counts only", async () => {
      await certificate(o, "now() + interval '20 days'");
      await lastDay(o, 5);
      const other = await new Session(admin).createOrg("rem3");
      await run();
      expect(await audits(o)).toEqual([
        {
          actor_user_id: null,
          target_type: "organization",
          target_id: o.id,
          details: { certificateExpiry: 1, cohortEnding: 1 },
        },
      ]);
      expect(await audits(other)).toEqual([]);
      await run(); // nothing new: no entry
      expect(await audits(o)).toHaveLength(1);
    });

    it("every organization gets its own; each person reads and marks only their own", async () => {
      const b = await new Session(admin).createOrg("remb");
      await certificate(o, "now() + interval '20 days'");
      await certificate(b, "now() + interval '50 days'");
      await run();
      expect(await keys(o)).toEqual(["certificate:30"]);
      expect(await keys(b)).toEqual(["certificate:60"]);

      const asPerson = async (user: string, org: string, sql: string) => {
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          user,
          org,
        ]);
        await q(`SET LOCAL ROLE ${APP_ROLE}`);
        const { rows } = await q(sql);
        await q("RESET ROLE");
        return rows;
      };
      const read = "SELECT organization_id FROM notifications";
      expect(await asPerson(o.learner1, o.id, read)).toEqual([{ organization_id: o.id }]);
      expect(await asPerson(b.learner1, b.id, read)).toEqual([{ organization_id: b.id }]);
      for (const [user, org] of [
        [o.learner1, b.id], // the right person in the other organization
        [b.learner1, o.id],
        [o.learner2, o.id], // a colleague
        [o.owner, o.id],
        ["", ""],
      ]) {
        expect(await asPerson(user, org, read)).toEqual([]);
      }
      const mark = (org: string) => `SELECT app.notifications_mark_read('${org}', NULL) AS n`;
      expect(await asPerson(o.learner2, o.id, mark(o.id))).toEqual([{ n: 0 }]);
      expect(await asPerson(o.learner1, o.id, mark(b.id))).toEqual([{ n: 0 }]);
      expect(await asPerson(o.learner1, o.id, mark(o.id))).toEqual([{ n: 1 }]);
      expect((await reminders(b))[0].read_at).toBeNull();
      // Read reminders stay known: they do not come back.
      await run();
      expect(await keys(o)).toHaveLength(1);
    });

    it("the application role cannot write a reminder itself; other roles cannot run the job", async () => {
      await certificate(o, "now() + interval '20 days'");
      await run();
      const refused = async (role: string, sql: string) => {
        await q("SAVEPOINT s");
        await q(`SET LOCAL ROLE ${role}`);
        await expect(q(sql), `${role}: ${sql}`).rejects.toMatchObject({ code: "42501" });
        await q("ROLLBACK TO s");
      };
      await refused(
        APP_ROLE,
        `INSERT INTO notifications (organization_id, user_id, kind, title)
         VALUES ('${o.id}', '${o.learner1}', 'cohort_ending', 'x')`,
      );
      await refused(APP_ROLE, "UPDATE notifications SET title = 'x'");
      await refused(APP_ROLE, "DELETE FROM notifications");
      for (const role of Object.values(INTEGRATION_ROLES)) {
        await refused(role, "SELECT * FROM app.create_due_reminders(1)");
      }
    });

    it("a row is a complete reminder or no reminder; its certificate must be of the organization", async () => {
      const b = await new Session(admin).createOrg("remc");
      const insert = async (
        fields: { certificate?: string; cohort?: string; key?: string },
        code: string,
      ) => {
        await q("SAVEPOINT s");
        const row = q(
          `INSERT INTO notifications (organization_id, user_id, kind, title, certificate_id,
             cohort_id, reminder_key) VALUES ($1,$2,'cohort_ending','x',$3,$4,$5)`,
          [o.id, o.learner1, fields.certificate, fields.cohort, fields.key],
        );
        await expect(row, JSON.stringify(fields)).rejects.toMatchObject({ code });
        await q("ROLLBACK TO s");
      };
      const { certificate: own, cohort } = o;
      await insert({ key: "k" }, "23514");
      await insert({ cohort }, "23514");
      await insert({ certificate: own, cohort, key: "k" }, "23514");
      await insert({ cohort, key: "" }, "23514");
      await insert({ certificate: b.certificate, key: "k" }, "23503");
      await insert({ cohort: b.cohort, key: "k" }, "23503");
      await insert({ cohort: o.closedCohort, key: "k".repeat(101) }, "23514");
    });
  });

  describe("two connections", () => {
    let one: pg.Client;
    let two: pg.Client;
    let o: Org;

    /** Committed: learner 1 and 2 each with a certificate that is the most overdue of all. */
    beforeEach(async () => {
      one = await connect();
      two = await connect();
      await q("BEGIN");
      o = await new Session(admin).createOrg("remx");
      // Committed events would be claimed by the event processor tests.
      await q("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
      await certificate(o, "now() - interval '6 days 23 hours 58 minutes'");
      await force(
        `INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1,$2,$3,$4)`,
        [o.eventPing, o.id, o.cohort, o.learner2],
      );
      await force(
        `INSERT INTO certificates (organization_id, enrollment_id, learner_user_id, program_id,
           certificate_number, verification_code, title, issued_at, expires_at, requirements_snapshot)
         SELECT organization_id, $2, $3, program_id, app.new_certificate_number(now()),
                app.new_certificate_code(), title, issued_at, expires_at, requirements_snapshot
           FROM certificates WHERE id = $1`,
        [o.certificate, o.eventPing, o.learner2],
      );
      await q("COMMIT");
      committed.push(o);
      await q("BEGIN", [], one);
      await q("BEGIN", [], two);
    });
    afterEach(async () => {
      for (const c of [one, two]) {
        await c.query("ROLLBACK").catch(() => undefined);
        await c.end();
      }
      // Never due again for a later test.
      await q("BEGIN");
      await force("UPDATE certificates SET expires_at = NULL WHERE organization_id = $1", [o.id]);
      await q("COMMIT");
    });
    /** Waits until this connection is blocked by another one. */
    async function blocked(c: pg.Client) {
      const pid = (c as unknown as { processID: number }).processID;
      for (let i = 0; i < 100; i++) {
        const { rows } = await q("SELECT cardinality(pg_blocking_pids($1)) AS n", [pid]);
        if (rows[0].n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("not blocked");
    }

    it("two runs at the same time: each reminder once, one audit entry", async () => {
      expect(await run(2, one)).toMatchObject({ checked: 2, created: 2 });
      const second = run(2, two);
      await blocked(two);
      await q("COMMIT", [], one);
      expect(await second).toMatchObject({ checked: 2, created: 0, skipped: 0 });
      await q("COMMIT", [], two);
      expect(await keys(o)).toEqual(["certificate:expired", "certificate:expired"]);
      expect(await audits(o)).toHaveLength(1);
    });

    it("the first run fails at the end: the second one creates everything", async () => {
      await run(2, one);
      const second = run(2, two);
      await blocked(two);
      await q("ROLLBACK", [], one);
      expect(await second).toMatchObject({ created: 2, skipped: 0 });
      await q("COMMIT", [], two);
      expect(await keys(o)).toHaveLength(2);
      expect(await audits(o)).toMatchObject([
        { details: { certificateExpiry: 2, cohortEnding: 0 } },
      ]);
    });

    it("a member who is being removed costs only their own reminder", async () => {
      const remove = () =>
        q(
          "DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2",
          [o.id, o.learner1],
          two,
        );
      await q("SAVEPOINT s", [], one);

      // The removal stays open: the job stops waiting after 2 seconds and goes on.
      await remove();
      expect(await run(2, one)).toMatchObject({ checked: 2, created: 1, skipped: 1 });
      await q("ROLLBACK TO s", [], one);

      // The removal finishes while the job waits.
      const running = run(2, one);
      await blocked(one);
      await q("COMMIT", [], two);
      expect(await running).toMatchObject({ checked: 2, created: 1, skipped: 1 });
      await q("COMMIT", [], one);
      expect((await reminders(o)).map((r) => r.user_id)).toEqual([o.learner2]);
    }, 15_000);
  });
});
