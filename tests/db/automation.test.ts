import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_ROLE, Session, inTransaction, type Org } from "./integration-fixture";
import { acquireAutomationLock, hasTestDatabase } from "./test-db";

/**
 * Stage 15.3: automation with self-hosted n8n (drizzle/0060_automation.sql) on real PostgreSQL.
 *
 * Every test runs in ONE transaction on the admin connection and is rolled back. Roles are switched
 * with SET LOCAL ROLE (credentialtrack_automation has PASSWORD NULL locally and in CI: nobody can
 * connect as it). The automation functions work across organizations, so every assertion looks
 * only at the test's own organization.
 */
const AUTOMATION = "credentialtrack_automation";
const KMS_ARN = "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000";

/** Exact allow-list of the automation role (design Section 8). */
const AUTOMATION_FUNCTIONS = [
  "app.automation_claim_deliveries(integer)",
  "app.automation_claim_emails(integer)",
  "app.automation_create_overdue_notices(integer)",
  "app.automation_delivery_secrets(uuid,uuid)",
  "app.automation_emit_time_events(integer)",
  "app.automation_job_begin(text,text)",
  "app.automation_job_finish(uuid,integer,boolean,jsonb,text)",
  "app.automation_notify_scheduled_reports(integer)",
  "app.automation_queue_notification_emails(integer)",
  "app.automation_queue_scheduled_reports(integer)",
  "app.automation_record_delivery_result(uuid,uuid,integer,text,integer)",
  "app.automation_record_email_result(uuid,uuid,text,text,text)",
  "app.automation_record_workflow_error(text,text)",
  "app.automation_retention_cleanup(integer)",
  "app.create_due_reminders(integer)",
  "app.flag_certificate_expiry(integer)",
];
/** Existing batch jobs (0032, 0058) that the automation role may now run as well. */
const EXISTING_JOBS = ["app.create_due_reminders(integer)", "app.flag_certificate_expiry(integer)"];
/** New web functions: credentialtrack_app only. */
const WEB_FUNCTIONS = [
  "app.report_schedule_change(uuid,uuid,text)",
  "app.report_schedule_create(uuid,report_export_type,report_export_format,jsonb,report_schedule_frequency,smallint)",
  "app.set_email_preference(uuid,boolean)",
  "app.webhook_delivery_replay(uuid,uuid)",
  "app.webhook_endpoint_create(uuid,uuid,text,text[])",
  "app.webhook_endpoint_secret_add(uuid,uuid,uuid,text,bytea,bytea,bytea,bytea)",
  "app.webhook_endpoint_secret_list(uuid,uuid)",
  "app.webhook_endpoint_secret_revoke(uuid,uuid,uuid)",
  "app.webhook_endpoint_send_ping(uuid,uuid)",
  "app.webhook_endpoint_set_active(uuid,uuid,boolean)",
  "app.webhook_endpoint_update(uuid,uuid,text,text[])",
];
/** New internal helpers: executable by nobody. */
const INTERNAL_FUNCTIONS = [
  "app.email_notification_kind_allowed(text)",
  "app.outgoing_event_emit(uuid,text,text,jsonb,uuid)",
  "app.report_schedule_check_parameters(jsonb)",
  "app.report_schedule_next_run(report_schedule_frequency,smallint,date)",
  "app.report_schedule_request_hash(uuid,uuid,report_export_type,report_export_format,jsonb)",
  "app.webhook_check_event_types(integrations,text[])",
  "app.webhook_endpoint_count_failure(uuid,uuid,boolean)",
  "app.webhook_endpoint_lock_for_admin(uuid,uuid)",
  "app.webhook_event_scope(text)",
];
/** Trigger functions: only the migration owner (creates the triggers). */
const TRIGGER_FUNCTIONS = [
  "app.certificates_outgoing_events()",
  "app.enrollments_outgoing_events()",
];
const NEW_TABLES = [
  "automation_job_runs",
  "email_deliveries",
  "email_preferences",
  "outgoing_events",
  "report_schedule_runs",
  "report_schedules",
  "webhook_deliveries",
  "webhook_delivery_attempts",
  "webhook_endpoint_secrets",
  "webhook_endpoints",
];

const signatures = (s: Session, names: string[]) =>
  s.q(
    `SELECT p.oid::regprocedure::text AS sig, p.prosecdef, pg_get_userbyid(p.proowner) AS owner,
            p.proconfig, coalesce(array(SELECT a.grantee::regrole::text
                                          FROM aclexplode(p.proacl) a
                                         WHERE a.privilege_type = 'EXECUTE'
                                           AND a.grantee <> p.proowner
                                         ORDER BY 1), '{}') AS grantees,
            coalesce((SELECT bool_or(a.grantee = 0) FROM aclexplode(p.proacl) a), p.proacl IS NULL)
              AS public_execute
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'app' AND p.oid::regprocedure::text = ANY($1)
      ORDER BY 1`,
    [names],
  );

/** Runs a statement as the automation role (no session context at all). */
const auto = (s: Session, sql: string, params: unknown[] = []) => s.as(AUTOMATION, sql, params);
/** Runs a statement as the web app for one member of one organization. */
const web = (s: Session, userId: string, orgId: string, sql: string, params: unknown[] = []) =>
  s.as(APP_ROLE, sql, params, { userId, orgId });

describe.skipIf(!hasTestDatabase)("automation 0060 (real PostgreSQL)", () => {
  // Stage 15.4: tests/db/automation-api.test.ts COMMITS deliveries and e-mails; never overlap.
  let releaseLock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    releaseLock = await acquireAutomationLock();
  });
  afterAll(async () => {
    await releaseLock?.();
  });

  describe("roles, grants and row-level security", () => {
    it("the automation role logs in, has both 60s timeouts and no memberships", async () => {
      await inTransaction(async (s) => {
        const { rows } = await s.q(
          `SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit,
                  rolconfig,
                  (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of
             FROM pg_roles r WHERE rolname = $1`,
          [AUTOMATION],
        );
        expect(rows[0]).toMatchObject({
          rolcanlogin: true,
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolinherit: false,
          member_of: 0,
        });
        expect(rows[0].rolconfig).toEqual(
          expect.arrayContaining([
            "statement_timeout=60s",
            "idle_in_transaction_session_timeout=60s",
          ]),
        );
      });
    });

    it("every new function: SECURITY DEFINER, owned by the helper role, fixed search_path, exact grantees", async () => {
      await inTransaction(async (s) => {
        const all = [...AUTOMATION_FUNCTIONS, ...WEB_FUNCTIONS, ...INTERNAL_FUNCTIONS];
        const { rows } = await signatures(s, [...all, ...TRIGGER_FUNCTIONS]);
        expect(rows.map((r) => r.sig).sort()).toEqual([...all, ...TRIGGER_FUNCTIONS].sort());
        for (const r of rows) {
          expect(r.prosecdef, r.sig).toBe(true);
          expect(r.owner, r.sig).toBe("credentialtrack_rls");
          // The two existing jobs (0032, 0058) keep their own settings; 0060's functions all use this.
          if (!EXISTING_JOBS.includes(r.sig))
            expect(r.proconfig, r.sig).toContain("search_path=pg_catalog, pg_temp");
          expect(r.public_execute, r.sig).toBe(false);
          const expected = AUTOMATION_FUNCTIONS.includes(r.sig)
            ? EXISTING_JOBS.includes(r.sig)
              ? null // existing jobs keep their earlier grantees as well
              : [AUTOMATION]
            : WEB_FUNCTIONS.includes(r.sig)
              ? [APP_ROLE]
              : TRIGGER_FUNCTIONS.includes(r.sig)
                ? ["credentialtrack_owner"]
                : [];
          if (expected) expect(r.grantees, r.sig).toEqual(expected);
          else expect(r.grantees, r.sig).toContain(AUTOMATION);
        }
      });
    });

    it("the automation role can execute exactly its allow-list and use no table", async () => {
      await inTransaction(async (s) => {
        const fns = await s.q(
          `SELECT p.oid::regprocedure::text AS sig FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname IN ('app', 'public')
              AND has_function_privilege($1, p.oid, 'EXECUTE')
              AND p.prokind = 'f'
              AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
            ORDER BY 1`,
          [AUTOMATION],
        );
        // Functions without an ACL are executable by PUBLIC; earlier migrations revoke those in
        // app. Everything the role can run must be on the allow-list.
        const app = fns.rows.map((r) => r.sig).filter((sig: string) => sig.startsWith("app."));
        expect(app.sort()).toEqual([...AUTOMATION_FUNCTIONS].sort());
        const tables = await s.q(
          `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'm', 'p')
              AND (has_table_privilege($1, c.oid, 'SELECT') OR has_table_privilege($1, c.oid, 'INSERT')
                   OR has_table_privilege($1, c.oid, 'UPDATE') OR has_table_privilege($1, c.oid, 'DELETE'))`,
          [AUTOMATION],
        );
        expect(tables.rows).toEqual([]);
      });
    });

    it("all new tables have forced row-level security; the app cannot read secrets, job runs or e-mail deliveries", async () => {
      await inTransaction(async (s) => {
        const { rows } = await s.q(
          `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
            WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1) ORDER BY 1`,
          [NEW_TABLES],
        );
        expect(rows.map((r) => r.relname)).toEqual(NEW_TABLES);
        for (const r of rows)
          expect([r.relname, r.relrowsecurity, r.relforcerowsecurity]).toEqual([
            r.relname,
            true,
            true,
          ]);
        for (const table of [
          "webhook_endpoint_secrets",
          "automation_job_runs",
          "email_deliveries",
        ]) {
          const p = await s.q("SELECT has_table_privilege($1, $2, 'SELECT') AS ok", [
            APP_ROLE,
            `public.${table}`,
          ]);
          expect(p.rows[0].ok, table).toBe(false);
        }
      });
    });
  });

  describe("job runs (idempotency and fencing)", () => {
    const begin = async (s: Session, job: string, key: string) =>
      (await auto(s, "SELECT * FROM app.automation_job_begin($1, $2)", [job, key])).rows[0];
    const finish = async (s: Session, run: string, execution: number, ok = true) =>
      (
        await auto(s, "SELECT app.automation_job_finish($1, $2, $3, $4, $5) AS recorded", [
          run,
          execution,
          ok,
          ok ? { created: 3 } : null,
          ok ? null : "boom",
        ])
      ).rows[0].recorded as boolean;

    it("started -> busy -> done with the stored counts; another job with the same key is refused", async () => {
      await inTransaction(async (s) => {
        const key = `test:${randomUUID()}`;
        const a = await begin(s, "overdue_training", key);
        expect(a).toMatchObject({ execution: 1, state: "started", result: null });
        expect(await begin(s, "overdue_training", key)).toMatchObject({ state: "busy" });
        expect(await finish(s, a.run_id, 1)).toBe(true);
        expect(await begin(s, "overdue_training", key)).toMatchObject({
          state: "done",
          result: { created: 3 },
        });
        expect(await finish(s, a.run_id, 1)).toBe(false); // finished already
        const e = await s.refused(AUTOMATION, "SELECT * FROM app.automation_job_begin($1, $2)", [
          "scheduled_reports",
          key,
        ]);
        expect(e).toMatchObject({ code: "22023", message: "idempotency_key_reused" });
      });
    });

    it("a stale run restarts with a new execution; the old worker is fenced out", async () => {
      await inTransaction(async (s) => {
        const key = `test:${randomUUID()}`;
        const a = await begin(s, "overdue_training", key);
        await s.q(
          "UPDATE automation_job_runs SET started_at = now() - interval '16 minutes' WHERE id = $1",
          [a.run_id],
        );
        const b = await begin(s, "overdue_training", key);
        expect(b).toMatchObject({ run_id: a.run_id, execution: 2, state: "started" });
        expect(await finish(s, a.run_id, 1)).toBe(false); // old worker: not recorded
        const row = (
          await s.q("SELECT status, execution FROM automation_job_runs WHERE id = $1", [a.run_id])
        ).rows[0];
        expect(row).toEqual({ status: "running", execution: 2 });
        expect(await finish(s, a.run_id, 2)).toBe(true);
      });
    });

    it("a failed run restarts at once with a new execution", async () => {
      await inTransaction(async (s) => {
        const key = `test:${randomUUID()}`;
        const a = await begin(s, "retention_cleanup", key);
        expect(await finish(s, a.run_id, 1, false)).toBe(true);
        expect(await begin(s, "retention_cleanup", key)).toMatchObject({
          execution: 2,
          state: "started",
        });
      });
    });
  });

  describe("overdue training (decision E5)", () => {
    /** Learner 1's open cohort ended `days` ago (UTC). */
    const endedDaysAgo = (s: Session, o: Org, days: number) =>
      s.q(
        `UPDATE cohorts SET start_date = '2020-01-01', end_date = (now() AT TIME ZONE 'UTC')::date - $2::int
          WHERE id = $1`,
        [o.cohort, days],
      );
    const notices = async (s: Session, o: Org) =>
      (
        await s.q(
          `SELECT user_id, kind::text AS kind, cohort_id, split_part(reminder_key, ':', 1) AS key,
                  right(reminder_key, 2) AS tail
             FROM notifications WHERE organization_id = $1 AND reminder_key IS NOT NULL
            ORDER BY kind, user_id`,
          [o.id],
        )
      ).rows;
    const run = (s: Session) =>
      auto(s, "SELECT * FROM app.automation_create_overdue_notices(1000)");

    it("learner notice + weekly summary to the coordinator; a second run creates nothing", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-od");
        const other = await new Session(s.client).createOrg("auto-od2");
        await s.q("SET LOCAL session_replication_role = replica");
        await endedDaysAgo(s, o, 2);
        await s.q("SET LOCAL session_replication_role = origin");
        await run(s);
        const n = await notices(s, o);
        expect(n).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              user_id: o.learner1,
              kind: "training_overdue",
              cohort_id: o.cohort,
              key: "overdue",
              tail: ":1",
            }),
            expect.objectContaining({
              user_id: o.coordinator,
              kind: "overdue_summary",
              cohort_id: null,
              key: "overdue-summary",
            }),
          ]),
        );
        expect(n).toHaveLength(2);
        expect(await notices(s, other)).toEqual([]); // nothing overdue there
        await run(s);
        expect(await notices(s, o)).toHaveLength(2);
      });
    });

    it("without a coordinator the summary goes to the owner and the admin", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-od3");
        await s.q("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          o.id,
          o.coordinator,
        ]);
        await s.q("SET LOCAL session_replication_role = replica");
        await endedDaysAgo(s, o, 8);
        await s.q("SET LOCAL session_replication_role = origin");
        await run(s);
        const n = await notices(s, o);
        const summary = n
          .filter((r) => r.kind === "overdue_summary")
          .map((r) => r.user_id)
          .sort();
        expect(summary).toEqual([o.owner, o.admin].sort());
        expect(n.find((r) => r.kind === "training_overdue")).toMatchObject({ tail: ":7" });
      });
    });

    it("the notification shape: only the overdue summary may have no subject", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-shape");
        const insert = (key: string) =>
          s.q(
            `INSERT INTO notifications (organization_id, user_id, kind, title, reminder_key)
             VALUES ($1, $2, 'overdue_summary', 'x', $3)`,
            [o.id, o.coordinator, key],
          );
        await insert("overdue-summary:2026-12-14");
        await expect(insert("other:2026-12-14")).rejects.toMatchObject({ code: "23514" });
      });
    });

    // ---- Stage 15.5: the rules in detail (decision E5) -----------------------------------
    interface Case {
      /** Days since the cohort's last day (UTC); 0 = today, negative = in the future. */
      endDaysAgo: number;
      enrollment?: "active" | "completed" | "withdrawn";
      membership?: "active" | "disabled";
      archivedProgram?: boolean;
      cohort?: "active" | "completed" | "cancelled";
    }
    /** A new learner of `o` with one enrollment in a new cohort (setup without guard triggers). */
    async function learnerCase(s: Session, o: Org, c: Case) {
      const user = randomUUID();
      const cohort = randomUUID();
      await s.q("SET LOCAL session_replication_role = replica");
      await s.q(
        "INSERT INTO users (id, cognito_sub, email, name) VALUES ($1, $2, $3, 'Case learner')",
        [user, `sub-${user}`, `case-${user.slice(0, 8)}@od.example`],
      );
      await s.q(
        `INSERT INTO memberships (organization_id, user_id, role, status)
         VALUES ($1, $2, 'learner', $3)`,
        [o.id, user, c.membership ?? "active"],
      );
      await s.q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1::uuid, $2, $3, 'Case ' || $1::text, '2020-01-01',
                 (now() AT TIME ZONE 'UTC')::date - $4::int, $5)`,
        [
          cohort,
          o.id,
          c.archivedProgram ? o.archivedProgram : o.program,
          c.endDaysAgo,
          c.cohort ?? "active",
        ],
      );
      const status = c.enrollment ?? "active";
      await s.q(
        `INSERT INTO enrollments (organization_id, cohort_id, user_id, status, completed_at,
                                  withdrawn_at, withdrawal_reason)
         VALUES ($1, $2, $3, $4::text::enrollment_status,
                 CASE WHEN $4::text = 'completed' THEN now() END,
                 CASE WHEN $4::text = 'withdrawn' THEN now() END,
                 CASE WHEN $4::text = 'withdrawn' THEN 'staff'::enrollment_withdrawal_reason END)`,
        [o.id, cohort, user, status],
      );
      await s.q("SET LOCAL session_replication_role = origin");
      return { user, cohort };
    }
    /** A new staff member of `o`. */
    async function staff(s: Session, o: Org, role: string, status = "active") {
      const user = randomUUID();
      await s.q(
        "INSERT INTO users (id, cognito_sub, email, name) VALUES ($1, $2, $3, 'Case staff')",
        [user, `sub-${user}`, `staff-${user.slice(0, 8)}@od.example`],
      );
      await s.q(
        "INSERT INTO memberships (organization_id, user_id, role, status) VALUES ($1, $2, $3, $4)",
        [o.id, user, role, status],
      );
      return user;
    }
    const setMembership = (s: Session, o: Org, user: string, status: string) =>
      s.q("UPDATE memberships SET status = $3 WHERE organization_id = $1 AND user_id = $2", [
        o.id,
        user,
        status,
      ]);
    const allNotices = async (s: Session, o: Org) =>
      (
        await s.q(
          `SELECT user_id, kind::text AS kind, title, cohort_id, reminder_key
             FROM notifications WHERE organization_id = $1
              AND kind IN ('training_overdue', 'overdue_summary')
            ORDER BY kind, user_id`,
          [o.id],
        )
      ).rows;
    const monday = async (s: Session) =>
      (
        await s.q(
          `SELECT to_char(date_trunc('week', now() AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS d,
                  to_char(date_trunc('week', now() AT TIME ZONE 'UTC') - interval '7 days',
                          'YYYY-MM-DD') AS last`,
        )
      ).rows[0] as { d: string; last: string };
    const endDate = async (s: Session, cohort: string) =>
      (
        await s.q("SELECT to_char(end_date, 'YYYY-MM-DD') AS d FROM cohorts WHERE id = $1", [
          cohort,
        ])
      ).rows[0].d as string;

    it("only genuinely overdue enrollments of active learners; the summary counts them", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("od-rules");
        // Overdue.
        const day2 = await learnerCase(s, o, { endDaysAgo: 2 });
        const day10 = await learnerCase(s, o, { endDaysAgo: 10 });
        const day45 = await learnerCase(s, o, { endDaysAgo: 45 }); // summary only (> 30 days)
        const done = await learnerCase(s, o, { endDaysAgo: 3, cohort: "completed" });
        // Not overdue, or not eligible.
        const excluded = [
          await learnerCase(s, o, { endDaysAgo: 0 }), // the last day is today
          await learnerCase(s, o, { endDaysAgo: -5 }), // still running
          await learnerCase(s, o, { endDaysAgo: 91 }), // older than 90 days
          await learnerCase(s, o, { endDaysAgo: 2, enrollment: "completed" }),
          await learnerCase(s, o, { endDaysAgo: 2, enrollment: "withdrawn" }),
          await learnerCase(s, o, { endDaysAgo: 2, membership: "disabled" }),
          await learnerCase(s, o, { endDaysAgo: 2, archivedProgram: true }),
          await learnerCase(s, o, { endDaysAgo: 2, cohort: "cancelled" }),
        ];
        await run(s);
        const n = await allNotices(s, o);
        const learnerNotices = n.filter((r) => r.kind === "training_overdue");
        expect(learnerNotices.map((r) => r.user_id).sort()).toEqual(
          [day2.user, day10.user, done.user].sort(),
        );
        for (const [c, tail] of [
          [day2, "1"],
          [day10, "7"],
          [done, "1"],
        ] as const) {
          expect(learnerNotices.find((r) => r.user_id === c.user)).toMatchObject({
            cohort_id: c.cohort,
            reminder_key: `overdue:${c.cohort}:${await endDate(s, c.cohort)}:${tail}`,
          });
        }
        const excludedUsers = new Set(excluded.map((c) => c.user));
        expect(n.some((r) => excludedUsers.has(r.user_id))).toBe(false);
        expect(n.some((r) => r.user_id === day45.user)).toBe(false);
        // The fixture's own learner (open cohort, ends in 30 days) is not overdue either.
        expect(n.some((r) => r.user_id === o.learner1)).toBe(false);
        // One summary, to the coordinator: a count only (day2, day10, day45, done).
        expect(n.filter((r) => r.kind === "overdue_summary")).toEqual([
          {
            user_id: o.coordinator,
            kind: "overdue_summary",
            title: "4 learners have overdue training",
            cohort_id: null,
            reminder_key: `overdue-summary:${(await monday(s)).d}`,
          },
        ]);
      });
    });

    it("summary recipients: every active coordinator; never owners, admins, assessors or learners then", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("od-coord");
        const second = await staff(s, o, "coordinator");
        const disabled = await staff(s, o, "coordinator", "disabled");
        const assessor = await staff(s, o, "assessor");
        await learnerCase(s, o, { endDaysAgo: 2 });
        await run(s);
        const summary = (await allNotices(s, o)).filter((r) => r.kind === "overdue_summary");
        expect(summary.map((r) => r.user_id).sort()).toEqual([o.coordinator, second].sort());
        for (const nobody of [o.owner, o.admin, disabled, assessor, o.learner1, o.learner2]) {
          expect(summary.some((r) => r.user_id === nobody)).toBe(false);
        }
        expect(summary[0].title).toBe("1 learner has overdue training");
      });
    });

    it("no ACTIVE coordinator: the active owners and admins get it (a disabled admin does not)", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("od-fallback");
        await setMembership(s, o, o.coordinator, "disabled");
        const disabledAdmin = await staff(s, o, "admin", "disabled");
        const assessor = await staff(s, o, "assessor");
        await learnerCase(s, o, { endDaysAgo: 2 });
        await run(s);
        const summary = (await allNotices(s, o)).filter((r) => r.kind === "overdue_summary");
        expect(summary.map((r) => r.user_id).sort()).toEqual([o.owner, o.admin].sort());
        for (const nobody of [o.coordinator, disabledAdmin, assessor]) {
          expect(summary.some((r) => r.user_id === nobody)).toBe(false);
        }
      });
    });

    it("one summary per recipient and ISO week (overdue-summary:<Monday>); learners once per window", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("od-week");
        const { d, last } = await monday(s);
        // Last week's summary does not block this week's; this week's (already there) does.
        const insertSummary = (user: string, key: string) =>
          s.q(
            `INSERT INTO notifications (organization_id, user_id, kind, title, reminder_key)
             VALUES ($1, $2, 'overdue_summary', 'earlier', $3)`,
            [o.id, user, key],
          );
        await insertSummary(o.coordinator, `overdue-summary:${last}`);
        const second = await staff(s, o, "coordinator");
        await insertSummary(second, `overdue-summary:${d}`);
        await learnerCase(s, o, { endDaysAgo: 2 });
        await learnerCase(s, o, { endDaysAgo: 9 });

        await run(s);
        const first = await allNotices(s, o);
        const summaries = first.filter((r) => r.kind === "overdue_summary");
        expect(
          summaries.filter((r) => r.user_id === o.coordinator).map((r) => r.reminder_key),
        ).toEqual(expect.arrayContaining([`overdue-summary:${last}`, `overdue-summary:${d}`]));
        // The second coordinator keeps the one they already had this week: no second copy.
        expect(summaries.filter((r) => r.user_id === second)).toEqual([
          expect.objectContaining({ title: "earlier", reminder_key: `overdue-summary:${d}` }),
        ]);
        expect(first.filter((r) => r.kind === "training_overdue")).toHaveLength(2);

        // Repeated runs change nothing.
        for (let i = 0; i < 3; i++) await run(s);
        expect(await allNotices(s, o)).toEqual(first);
        const { rows } = await s.q(
          `SELECT reminder_key, user_id, count(*)::int AS n FROM notifications
            WHERE organization_id = $1 AND reminder_key IS NOT NULL
            GROUP BY 1, 2 HAVING count(*) > 1`,
          [o.id],
        );
        expect(rows).toEqual([]);
      });
    });

    it("two organizations: own learners counted, own staff told; the web app cannot see across", async () => {
      await inTransaction(async (s) => {
        const a = await new Session(s.client).createOrg("od-orga");
        const b = await new Session(s.client).createOrg("od-orgb");
        await learnerCase(s, a, { endDaysAgo: 2 });
        await learnerCase(s, a, { endDaysAgo: 3 });
        const bLearner = await learnerCase(s, b, { endDaysAgo: 2 });
        // B's coordinator is also a (not overdue) learner in A: still nothing about A for them.
        await s.q(
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'learner')",
          [a.id, b.coordinator],
        );
        await run(s);
        const na = await allNotices(s, a);
        const nb = await allNotices(s, b);
        expect(na.find((r) => r.kind === "overdue_summary")?.title).toBe(
          "2 learners have overdue training",
        );
        expect(nb.find((r) => r.kind === "overdue_summary")?.title).toBe(
          "1 learner has overdue training",
        );
        expect(na.some((r) => r.user_id === b.coordinator)).toBe(false);
        const members = async (o: Org) =>
          new Set(
            (
              await s.q("SELECT user_id FROM memberships WHERE organization_id = $1", [o.id])
            ).rows.map((r) => r.user_id),
          );
        const aMembers = await members(a);
        const bMembers = await members(b);
        expect(na.every((r) => aMembers.has(r.user_id))).toBe(true);
        expect(nb.every((r) => bMembers.has(r.user_id))).toBe(true);
        // No title names a person, a cohort or another organization.
        for (const r of [...na, ...nb].filter((x) => x.kind === "overdue_summary")) {
          expect(r.title).toMatch(/^\d+ learners? (has|have) overdue training$/);
        }

        // Row-level security: B's coordinator sees B's summary in B, nothing of A from either.
        const see = (userId: string, orgId: string, about: string) =>
          web(
            s,
            userId,
            orgId,
            "SELECT count(*)::int AS n FROM notifications WHERE organization_id = $1",
            [about],
          );
        expect((await see(b.coordinator, b.id, b.id)).rows[0].n).toBe(1);
        expect((await see(b.coordinator, b.id, a.id)).rows[0].n).toBe(0);
        expect((await see(b.coordinator, a.id, a.id)).rows[0].n).toBe(0);
        // B's learner sees only their own notice.
        expect((await see(bLearner.user, b.id, b.id)).rows[0].n).toBe(1);
      });
    });

    it("an empty organization and one without eligible learners: nothing, and the run succeeds", async () => {
      await inTransaction(async (s) => {
        const empty = await new Session(s.client).createOrg("od-empty");
        await s.q("DELETE FROM enrollments WHERE organization_id = $1", [empty.id]);
        const quiet = await new Session(s.client).createOrg("od-quiet");
        await learnerCase(s, quiet, { endDaysAgo: -3 });
        await learnerCase(s, quiet, { endDaysAgo: 2, enrollment: "completed" });
        const { rows } = await run(s);
        expect(rows).toHaveLength(1);
        expect(Object.values(rows[0]).every((v) => Number.isInteger(v))).toBe(true);
        expect(await allNotices(s, empty)).toEqual([]);
        expect(await allNotices(s, quiet)).toEqual([]);
      });
    });

    it("in small batches every notice is created exactly once", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("od-batch");
        for (const days of [2, 3, 8]) await learnerCase(s, o, { endDaysAgo: days });
        // Other organizations' notices may come first: run until this one is complete.
        for (let i = 0; i < 40 && (await allNotices(s, o)).length < 4; i++) {
          const { rows } = await auto(s, "SELECT * FROM app.automation_create_overdue_notices(1)");
          expect(rows[0].created).toBeLessThanOrEqual(1);
        }
        const n = await allNotices(s, o);
        expect(n).toHaveLength(4); // 3 learners + 1 coordinator summary
        expect(new Set(n.map((r) => `${r.user_id}|${r.reminder_key}`)).size).toBe(4);
        for (let i = 0; i < 3; i++) await run(s);
        expect(await allNotices(s, o)).toEqual(n);
      });
    });

    it("refuses a batch size outside 1..1000", async () => {
      await inTransaction(async (s) => {
        await expect(
          auto(s, "SELECT * FROM app.automation_create_overdue_notices(0)"),
        ).rejects.toMatchObject({ code: "22023" });
      });
    });
  });

  describe("notification e-mails (decision E2)", () => {
    /** A recent, unread training_overdue notice for learner 1 (or another kind). */
    const notice = async (s: Session, o: Org, kind = "training_overdue") =>
      (
        await s.q(
          `INSERT INTO notifications (organization_id, user_id, kind, title, cohort_id, reminder_key)
           VALUES ($1, $2, $3::notification_kind, 'Overdue', $4, $5) RETURNING id`,
          [o.id, o.learner1, kind, o.cohort, `overdue:${randomUUID()}:1`],
        )
      ).rows[0].id as string;
    const optIn = (s: Session, o: Org, on = true) =>
      web(s, o.learner1, o.id, "SELECT app.set_email_preference($1, $2)", [o.id, on]);
    const queue = (s: Session) =>
      auto(s, "SELECT * FROM app.automation_queue_notification_emails(1000)");
    const claim = async (s: Session, o: Org) =>
      (await auto(s, "SELECT * FROM app.automation_claim_emails(25)")).rows
        .filter((r) => r.organization_slug.startsWith("it-auto-mail"))
        .filter((r) => r.recipient_email.includes(o.learner1.slice(0, 8)));
    const result = (
      s: Session,
      id: string,
      token: string,
      outcome: string,
      msgId: string | null = null,
    ) =>
      auto(s, "SELECT * FROM app.automation_record_email_result($1, $2, $3, $4, $5)", [
        id,
        token,
        outcome,
        null,
        msgId,
      ]);
    const row = async (s: Session, notificationId: string) =>
      (await s.q("SELECT * FROM email_deliveries WHERE notification_id = $1", [notificationId]))
        .rows[0];

    it("opt-in: no preference row = no e-mail; switched on = one e-mail, sent once", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-mail1");
        const n = await notice(s, o);
        await queue(s);
        expect(await row(s, n)).toBeUndefined();
        await optIn(s, o);
        await queue(s);
        await queue(s);
        expect(await row(s, n)).toMatchObject({
          status: "pending",
          notification_kind: "training_overdue",
        });
        const [c] = await claim(s, o);
        expect(c).toMatchObject({ attempt: 1, notification_kind: "training_overdue" });
        const r = await result(s, c.email_id, c.claim_token, "sent", "msg-1@example");
        expect(r.rows[0]).toMatchObject({ email_status: "sent" });
        expect(await claim(s, o)).toEqual([]);
        // The change of preference is audited.
        const audit = await s.q(
          "SELECT count(*)::int AS n FROM audit_events WHERE organization_id = $1 AND action = 'email.preference_changed'",
          [o.id],
        );
        expect(audit.rows[0].n).toBe(1);
      });
    });

    it("scheduled-report and assessment notices are never e-mailed (allowlist, also by direct insert)", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-mail2");
        await optIn(s, o);
        const n = await notice(s, o);
        await s.q("SAVEPOINT x");
        await expect(
          s.q(
            `INSERT INTO email_deliveries (organization_id, user_id, notification_id, notification_kind)
             VALUES ($1, $2, $3, 'scheduled_report')`,
            [o.id, o.learner1, n],
          ),
        ).rejects.toMatchObject({ code: "23514" });
        await s.q("ROLLBACK TO SAVEPOINT x");
        const allowed = await s.q(
          `SELECT k, app.email_notification_kind_allowed(k) AS ok FROM unnest($1::text[]) k`,
          [
            [
              "certificate_expiry",
              "cohort_ending",
              "training_overdue",
              "overdue_summary",
              "scheduled_report",
              "assessment_requested",
            ],
          ],
        );
        expect(Object.fromEntries(allowed.rows.map((r) => [r.k, r.ok]))).toEqual({
          certificate_expiry: true,
          cohort_ending: true,
          training_overdue: true,
          overdue_summary: true,
          scheduled_report: false,
          assessment_requested: false,
        });
      });
    });

    it("read before the claim or preference switched off: failed with a code, nothing returned", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-mail3");
        await optIn(s, o);
        const read = await notice(s, o);
        await queue(s);
        await s.q("UPDATE notifications SET read_at = now() WHERE id = $1", [read]);
        expect(await claim(s, o)).toEqual([]);
        expect(await row(s, read)).toMatchObject({
          status: "failed",
          last_error_code: "notification_read",
        });
        const off = await notice(s, o);
        await queue(s);
        await optIn(s, o, false);
        expect(await claim(s, o)).toEqual([]);
        expect(await row(s, off)).toMatchObject({
          status: "failed",
          last_error_code: "email_disabled",
        });
      });
    });

    it("lease ran out: unknown (lease_expired), never claimed again; a late 'sent' is not accepted", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-mail4");
        await optIn(s, o);
        const n1 = await notice(s, o);
        const n2 = await notice(s, o);
        await queue(s);
        const claimed = await claim(s, o);
        expect(claimed).toHaveLength(2);
        await s.q(
          "UPDATE email_deliveries SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE notification_id = ANY($1)",
          [[n1, n2]],
        );
        const first = await row(s, n1);
        const late = claimed.find((c) => c.email_id === first.id)!;
        const r = await result(s, late.email_id, late.claim_token, "sent", "msg-late@example");
        expect(r.rows[0]).toMatchObject({ email_status: "unknown" });
        expect(await row(s, n1)).toMatchObject({
          status: "unknown",
          last_error_code: "lease_expired",
          provider_message_id: null,
        });
        // The other one is swept by the next claim, and nothing is claimed again.
        expect(await claim(s, o)).toEqual([]);
        expect(await row(s, n2)).toMatchObject({
          status: "unknown",
          last_error_code: "lease_expired",
        });
        expect(await claim(s, o)).toEqual([]);
      });
    });

    it("retryable -> retrying with a delay; permanent -> failed; unknown -> unknown (result_unknown)", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-mail5");
        await optIn(s, o);
        const ns = [await notice(s, o), await notice(s, o), await notice(s, o)];
        await queue(s);
        const claimed = await claim(s, o);
        const byNotice = async (n: string) => {
          const id = (await row(s, n)).id;
          return claimed.find((c) => c.email_id === id)!;
        };
        const a = await byNotice(ns[0]);
        const r1 = await result(s, a.email_id, a.claim_token, "retryable");
        expect(r1.rows[0].email_status).toBe("retrying");
        expect(r1.rows[0].next_attempt_at).toBeInstanceOf(Date);
        const b = await byNotice(ns[1]);
        expect((await result(s, b.email_id, b.claim_token, "permanent")).rows[0].email_status).toBe(
          "failed",
        );
        const c = await byNotice(ns[2]);
        expect((await result(s, c.email_id, c.claim_token, "unknown")).rows[0].email_status).toBe(
          "unknown",
        );
        expect(await row(s, ns[2])).toMatchObject({ last_error_code: "result_unknown" });
        // A result for an old token is refused.
        const e = await s.refused(
          AUTOMATION,
          "SELECT * FROM app.automation_record_email_result($1, $2, 'sent', NULL, 'x@y')",
          [c.email_id, c.claim_token],
        );
        expect(e).toMatchObject({ code: "P0002", message: "claim_lost" });
      });
    });
  });

  describe("outgoing webhooks (decision E7)", () => {
    const createEndpoint = async (s: Session, o: Org, url = "https://hooks.acme.io/ct;v=1") => {
      const id = (
        await web(s, o.owner, o.id, "SELECT app.webhook_endpoint_create($1, $2, $3, $4) AS id", [
          o.id,
          o.integration,
          url,
          ["webhook.ping", "certificate.revoked"],
        ])
      ).rows[0].id as string;
      await web(
        s,
        o.owner,
        o.id,
        `SELECT app.webhook_endpoint_secret_add($1, $2, $3, $4, '\\x01'::bytea,
                decode(repeat('00',12),'hex'), '\\x02'::bytea, decode(repeat('00',16),'hex'))`,
        [o.id, id, randomUUID(), KMS_ARN],
      );
      return id;
    };
    const ping = (s: Session, o: Org, endpoint: string) =>
      web(s, o.owner, o.id, "SELECT app.webhook_endpoint_send_ping($1, $2) AS n", [o.id, endpoint]);
    const claim = async (s: Session, o: Org) =>
      (await auto(s, "SELECT * FROM app.automation_claim_deliveries(10)")).rows.filter(
        (r) => r.organization_id === o.id,
      );

    it("URL rules: https host names only (a ';' in the path is allowed), no IP, no internal names", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-url");
        await createEndpoint(s, o);
        for (const url of [
          "http://hooks.acme.io/x",
          "https://10.0.0.1/x",
          "https://hooks.internal/x",
          "https://hooks.acme.io:8443/x",
        ]) {
          const e = await s.refused(
            APP_ROLE,
            "SELECT app.webhook_endpoint_create($1, $2, $3, $4)",
            [o.id, o.integration, url, ["webhook.ping"]],
            { userId: o.owner, orgId: o.id },
          );
          expect(e.code, url).toBe("23514");
        }
      });
    });

    it("ping -> claim -> secrets for the current claim only -> 2xx succeeded", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-wh1");
        const endpoint = await createEndpoint(s, o);
        expect((await ping(s, o, endpoint)).rows[0].n).toBe(1);
        const [d] = await claim(s, o);
        expect(d).toMatchObject({ endpoint_id: endpoint, event_type: "webhook.ping", attempt: 1 });
        const secrets = await auto(s, "SELECT * FROM app.automation_delivery_secrets($1, $2)", [
          d.delivery_id,
          d.claim_token,
        ]);
        expect(secrets.rows).toHaveLength(1);
        const wrong = await s.refused(
          AUTOMATION,
          "SELECT * FROM app.automation_delivery_secrets($1, $2)",
          [d.delivery_id, randomUUID()],
        );
        expect(wrong.code).toBe("P0002");
        const r = await auto(
          s,
          "SELECT * FROM app.automation_record_delivery_result($1, $2, 204, NULL, 120)",
          [d.delivery_id, d.claim_token],
        );
        expect(r.rows[0].delivery_status).toBe("succeeded");
        expect(await claim(s, o)).toEqual([]);
      });
    });

    it("a lease that runs out on the last attempt dead-letters AND counts toward disabling the endpoint", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-wh2");
        const endpoint = await createEndpoint(s, o);
        await ping(s, o, endpoint);
        await s.q("UPDATE webhook_endpoints SET consecutive_failures = 4 WHERE id = $1", [
          endpoint,
        ]);
        await s.q(
          "UPDATE webhook_deliveries SET attempts = max_attempts - 1 WHERE endpoint_id = $1",
          [endpoint],
        );
        const [d] = await claim(s, o);
        expect(d.attempt).toBe(8);
        await s.q(
          "UPDATE webhook_deliveries SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
          [d.delivery_id],
        );
        await claim(s, o); // sweeps the expired lease
        const del = (
          await s.q("SELECT status, last_error_code FROM webhook_deliveries WHERE id = $1", [
            d.delivery_id,
          ])
        ).rows[0];
        expect(del).toEqual({ status: "dead_lettered", last_error_code: "lease_expired" });
        const ep = (
          await s.q(
            "SELECT status, disabled_reason, consecutive_failures FROM webhook_endpoints WHERE id = $1",
            [endpoint],
          )
        ).rows[0];
        expect(ep).toEqual({
          status: "disabled",
          disabled_reason: "too_many_failures",
          consecutive_failures: 5,
        });
        const audits = await s.q(
          "SELECT action FROM audit_events WHERE organization_id = $1 AND action IN ('webhook.delivery_dead_lettered', 'webhook.endpoint_disabled') ORDER BY action",
          [o.id],
        );
        expect(audits.rows.map((r) => r.action)).toEqual([
          "webhook.delivery_dead_lettered",
          "webhook.endpoint_disabled",
        ]);
      });
    });

    it("no endpoint with an active signing secret = no event and no delivery (B2)", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-wh3");
        await web(s, o.owner, o.id, "SELECT app.webhook_endpoint_create($1, $2, $3, $4)", [
          o.id,
          o.integration,
          "https://hooks.acme.io/no-secret",
          ["webhook.ping"],
        ]);
        const emit =
          "SELECT app.outgoing_event_emit($1, 'webhook.ping', $2, '{}'::jsonb, NULL) AS n";
        expect((await s.q(emit, [o.id, `webhook.ping:${randomUUID()}`])).rows[0].n).toBe(0);
        const n = await s.q(
          "SELECT count(*)::int AS n FROM outgoing_events WHERE organization_id = $1",
          [o.id],
        );
        expect(n.rows[0].n).toBe(0);
      });
    });
  });

  describe("scheduled reports (decision E6)", () => {
    it("queued once as the owner through the export queue; the next run moves after today", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-rep");
        const id = (
          await web(
            s,
            o.owner,
            o.id,
            "SELECT app.report_schedule_create($1, 'completion', 'csv', '{}'::jsonb, 'weekly', 1::smallint) AS id",
            [o.id],
          )
        ).rows[0].id as string;
        await s.q(
          "UPDATE report_schedules SET next_run_on = (now() AT TIME ZONE 'UTC')::date WHERE id = $1",
          [id],
        );
        await auto(s, "SELECT * FROM app.automation_queue_scheduled_reports(100)");
        await auto(s, "SELECT * FROM app.automation_queue_scheduled_reports(100)");
        const runs = await s.q(
          "SELECT export_id FROM report_schedule_runs WHERE schedule_id = $1",
          [id],
        );
        expect(runs.rows).toHaveLength(1);
        const exp = await s.q(
          "SELECT requested_by_user_id, scope::text, status::text FROM report_exports WHERE id = $1",
          [runs.rows[0].export_id],
        );
        expect(exp.rows[0]).toEqual({
          requested_by_user_id: o.owner,
          scope: "organization",
          status: "queued",
        });
        const next = await s.q(
          "SELECT next_run_on > (now() AT TIME ZONE 'UTC')::date AS later FROM report_schedules WHERE id = $1",
          [id],
        );
        expect(next.rows[0].later).toBe(true);
      });
    });

    it("a learner cannot schedule reports", async () => {
      await inTransaction(async (s) => {
        const o = await new Session(s.client).createOrg("auto-rep2");
        const e = await s.refused(
          APP_ROLE,
          "SELECT app.report_schedule_create($1, 'completion', 'csv', '{}'::jsonb, 'weekly', 1::smallint)",
          [o.id],
          { userId: o.learner1, orgId: o.id },
        );
        expect(e.code).toBe("42501");
      });
    });
  });
});
