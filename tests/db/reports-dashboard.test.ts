import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 12.3: the reporting dashboard's service (src/server/training/reports.ts) end to end
 * against the real database as the application role: the page permission decision
 * (evaluateOrgAccess, only the session is supplied by the test), the loaders, and the trusted
 * report functions of drizzle/0035 (whose numbers tests/db/reports.test.ts already checks by
 * hand). Here we check what the APPLICATION adds: who may call what, that each loader passes the
 * right parameters to the right function, that dates arrive as exact calendar-day text, paging
 * totals, and that nothing private leaks.
 *
 * Organization R:
 *   P1 "Alpha" (requirement: 600 approved minutes), P2 "Beta" (no requirements)
 *   K1 (P1, 2026-01-31..2026-12-31), K2 (P2, 2025-03-01..2025-12-31)
 *   e1 Ava/K1/active    approved 600 classroom, pending 60 online, rejected 30, withdrawn 15,
 *                       revoked 90 classroom  -> eligible; certificate c1 valid, expires in 20 days
 *   e2 Ben/K1/completed approved 100 -> requirements_not_met; certificate c2 revoked
 *   e3 Cara/K1/withdrawn (note is private) -> withdrawn
 *   e4 Ava/K2/active    -> no_requirements; certificate c3 expired 5 days ago
 *   e5 Dan (former member)/K1/active
 *   30 bulk learners in K2 (for paging)
 * Organization B: one coordinator, one learner, one enrollment (the other tenant).
 */
describe.skipIf(!hasTestDatabase)("reporting dashboard (real database)", () => {
  let reports: typeof import("@/server/training/reports");
  let orgAccess: typeof import("@/server/authz/org-access");
  let perms: typeof import("@/server/training/ui-permissions");
  let errors: typeof import("@/server/errors");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
  }
  const R: Org = { id: randomUUID(), slug: `t123-${run}-r` };
  const B: Org = { id: randomUUID(), slug: `t123-${run}-b` };
  const people: Record<string, { id: string; org: Org; role: Role | null }> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const actor = (who: string, role?: Role, org?: Org) => ({
    user: { id: people[who].id },
    org: { id: (org ?? people[who].org).id },
    role: (role ?? people[who].role) as Role,
  });
  const session = (who: string): Session =>
    helpers.makeSession({
      user: {
        sub: `t123-${run}-${who}`,
        email: `t123-${run}-${who}@example.com`,
        name: who,
        dbUserId: people[who].id,
      },
    });

  const [P1, P2, PB] = [randomUUID(), randomUUID(), randomUUID()];
  const [K1, K2, KB] = [randomUUID(), randomUUID(), randomUUID()];
  const [e1, e2, e3, e4, e5, eB] = [1, 2, 3, 4, 5, 6].map(() => randomUUID());
  const H: Record<string, string> = {};
  const C: Record<string, { id: string; number: string; code: string }> = {};

  async function addPerson(who: string, role: Role | null, org: Org, name = `T123 ${who}`) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t123-${run}-${who}`,
      `t123-${run}-${who}@example.com`,
      name,
    ]);
    if (role) {
      await replica(() =>
        q(
          "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '3 years')",
          [org.id, id, role],
        ).then(() => undefined),
      );
    }
    people[who] = { id, org, role };
  }

  async function replica(fn: () => Promise<void>) {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      await fn();
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  async function hour(
    key: string,
    o: {
      enrollment: string;
      learner: string;
      minutes: number;
      category: string;
      status: string;
      activity: string;
      created: string;
      reviewed?: string;
      withdrawn?: string;
      revoked?: string;
    },
  ) {
    const id = randomUUID();
    await q(
      `INSERT INTO hour_entries (id, organization_id, enrollment_id, learner_user_id, activity_date,
                                 minutes, description, status, category, reviewed_at,
                                 reviewed_by_user_id, review_note, withdrawn_at, revoked_at,
                                 revoked_by_user_id, revocation_reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,'Private activity description',$7::hour_entry_status,
               $8::hour_category,$9::timestamptz,$10,
               CASE WHEN $7 = 'rejected' THEN 'Private review note' END,
               $11::timestamptz,$12::timestamptz,
               CASE WHEN $12::timestamptz IS NOT NULL THEN $10::uuid END,
               CASE WHEN $12::timestamptz IS NOT NULL THEN 'Private revocation reason' END,
               $13::timestamptz)`,
      [
        id,
        people[o.learner].org.id,
        o.enrollment,
        people[o.learner].id,
        o.activity,
        o.minutes,
        o.status,
        o.category,
        o.reviewed ?? null,
        o.reviewed ? people.coord.id : null,
        o.withdrawn ?? null,
        o.revoked ?? null,
        o.created,
      ],
    );
    H[key] = id;
  }

  async function certificate(
    key: string,
    org: Org,
    o: { enrollment: string; learner: string; program: string; issued: string },
    expires: string | null,
    revoked = false,
  ) {
    const id = randomUUID();
    await q(
      `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                 certificate_number, verification_code, title, issued_at,
                                 expires_at, status, requirements_snapshot, revoked_at,
                                 revocation_reason)
       VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
               'Certificate of Clinical Competence', $6::timestamptz,
               CASE WHEN $7::text IS NULL THEN NULL ELSE now() + $7::interval END,
               $8::text::certificate_status, '{"version":1,"requirements":[]}'::jsonb,
               CASE WHEN $8::text = 'revoked' THEN now() END,
               CASE WHEN $8::text = 'revoked' THEN 'Private certificate revocation reason' END)`,
      [
        id,
        org.id,
        o.enrollment,
        people[o.learner].id,
        o.program,
        o.issued,
        expires,
        revoked ? "revoked" : "valid",
      ],
    );
    const row = (
      await q("SELECT certificate_number, verification_code FROM certificates WHERE id = $1", [id])
    ).rows[0];
    C[key] = { id, number: row.certificate_number, code: row.verification_code };
  }

  /** A report function called directly as the application role (the reference result). */
  async function direct(who: string, text: string, params: unknown[]) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [people[who].id, people[who].org.id],
      );
      return (await db.query(text, params)).rows;
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }

  const STAFF = ["owner", "admin", "coord"] as const;
  const DEFAULTS = () => ({
    completion: reports.parseCompletionQuery({}).query,
    cohorts: reports.parseCohortQuery({}).query,
    learners: reports.parseLearnerQuery({}).query,
    hours: reports.parseHoursSummaryQuery({}).query,
    entries: reports.parseHoursEntryQuery({}).query,
    certificates: reports.parseCertificateQuery({}).query,
  });
  /** Every staff loader with default filters, as `a`. */
  const allStaffLoaders = (a: ReturnType<typeof actor>) => {
    const d = DEFAULTS();
    return [
      () => reports.getCompletionReport(a, d.completion),
      () => reports.getCohortReport(a, d.cohorts),
      () => reports.getLearnerReport(a, d.learners),
      () => reports.getHoursSummaryReport(a, d.hours),
      () => reports.getHoursEntryReport(a, d.entries),
      () => reports.getCertificateReport(a, d.certificates),
    ];
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    reports = await import("@/server/training/reports");
    orgAccess = await import("@/server/authz/org-access");
    perms = await import("@/server/training/ui-permissions");
    errors = await import("@/server/errors");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    // The reference calls read DATE columns as text, exactly like the service.
    const types = {
      getTypeParser: ((oid: number, format?: "text" | "binary") =>
        oid === 1082 ? (v: string) => v : pg.types.getTypeParser(oid, format as "text")) as never,
    };
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 2, types });

    for (const [org, who] of [
      [R, "owner"],
      [B, "ownerB"],
    ] as const) {
      await addPerson(who, null, org);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T123 ${org.slug}`, people[who].id],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, people[who].id],
      );
      people[who].role = "owner";
    }
    await addPerson("admin", "admin", R);
    await addPerson("coord", "coordinator", R);
    await addPerson("assessor", "assessor", R);
    await addPerson("l1", "learner", R, "Ava Learner");
    await addPerson("l2", "learner", R, "Ben Learner");
    await addPerson("l3", "learner", R, "Cara Learner");
    await addPerson("l4", null, R, "Dan Former");
    await addPerson("coordB", "coordinator", B);
    await addPerson("lB", "learner", B, "Zed Other");

    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$4,'Alpha Program','active'), ($2,$4,'Beta Program','active'),
         ($3,$5,'B Program','active')`,
      [P1, P2, PB, R.id, B.id],
    );
    await replica(async () => {
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
           ($1,$4,$5,'K1 Spring','2026-01-31','2026-12-31','active'),
           ($2,$4,$6,'K2 Beta','2025-03-01','2025-12-31','completed'),
           ($3,$7,$8,'KB','2026-01-01','2026-12-31','active')`,
        [K1, K2, KB, R.id, P1, P2, B.id, PB],
      );
      const en = (
        id: string,
        org: Org,
        cohort: string,
        who: string,
        status: string,
        created: string,
        extra = "NULL, NULL, NULL, NULL",
      ) =>
        q(
          `INSERT INTO enrollments (id, organization_id, cohort_id, user_id, status, created_at,
                                    completed_at, withdrawn_at, withdrawal_reason, withdrawal_note)
           VALUES ($1,$2,$3,$4,$5::enrollment_status,$6::timestamptz, ${extra})`,
          [id, org.id, cohort, people[who].id, status, created],
        );
      // 00:30 UTC: a local-time Date would show the PREVIOUS day west of UTC.
      await en(e1, R, K1, "l1", "active", "2026-02-01T00:30:00Z");
      await en(
        e2,
        R,
        K1,
        "l2",
        "completed",
        "2026-02-02T23:30:00Z",
        "'2026-10-01T08:00:00Z', NULL, NULL, NULL",
      );
      await en(
        e3,
        R,
        K1,
        "l3",
        "withdrawn",
        "2026-02-03T10:00:00Z",
        "NULL, '2026-04-01T08:00:00Z', 'staff', 'Private withdrawal note'",
      );
      await en(e4, R, K2, "l1", "active", "2025-03-02T10:00:00Z");
      await en(e5, R, K1, "l4", "active", "2026-06-02T10:00:00Z");
      await en(eB, B, KB, "lB", "active", "2026-02-01T10:00:00Z");

      await q(
        `INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes, status)
         VALUES ($1,$2,'min_hours',600,'active')`,
        [R.id, P1],
      );

      await hour("approved", {
        enrollment: e1,
        learner: "l1",
        minutes: 600,
        category: "classroom",
        status: "approved",
        activity: "2026-03-01",
        created: "2026-03-02T09:00:00Z",
        reviewed: "2026-03-05T12:00:00Z",
      });
      await hour("pending", {
        enrollment: e1,
        learner: "l1",
        minutes: 60,
        category: "online",
        status: "submitted",
        activity: "2026-06-01",
        created: "2026-06-01T00:00:00Z",
      });
      await hour("rejected", {
        enrollment: e1,
        learner: "l1",
        minutes: 30,
        category: "other",
        status: "rejected",
        activity: "2026-03-20",
        created: "2026-04-01T09:00:00Z",
        reviewed: "2026-04-02T09:00:00Z",
      });
      await hour("withdrawn", {
        enrollment: e1,
        learner: "l1",
        minutes: 15,
        category: "other",
        status: "withdrawn",
        activity: "2026-03-21",
        created: "2026-04-03T09:00:00Z",
        withdrawn: "2026-04-04T09:00:00Z",
      });
      await hour("revoked", {
        enrollment: e1,
        learner: "l1",
        minutes: 90,
        category: "classroom",
        status: "revoked",
        activity: "2026-03-22",
        created: "2026-04-05T09:00:00Z",
        reviewed: "2026-04-06T09:00:00Z",
        revoked: "2026-04-07T09:00:00Z",
      });
      await hour("e2approved", {
        enrollment: e2,
        learner: "l2",
        minutes: 100,
        category: "classroom",
        status: "approved",
        activity: "2026-03-02",
        created: "2026-03-03T09:00:00Z",
        reviewed: "2026-03-04T09:00:00Z",
      });

      await certificate(
        "c1",
        R,
        { enrollment: e1, learner: "l1", program: P1, issued: "2026-11-01T00:30:00Z" },
        "20 days",
      );
      await certificate(
        "c2",
        R,
        { enrollment: e2, learner: "l2", program: P1, issued: "2026-10-02T10:00:00Z" },
        null,
        true,
      );
      await certificate(
        "c3",
        R,
        { enrollment: e4, learner: "l1", program: P2, issued: "2025-12-20T10:00:00Z" },
        "-5 days",
      );

      // 30 more learners in K2, for paging.
      await q(
        `WITH u AS (
           INSERT INTO users (id, cognito_sub, email, name)
           SELECT gen_random_uuid(), 't123-${run}-bulk-' || g, 't123-${run}-bulk-' || g || '@example.com',
                  'Bulk Learner ' || lpad(g::text, 2, '0')
             FROM generate_series(1, 30) g
           RETURNING id),
         m AS (
           INSERT INTO memberships (organization_id, user_id, role, created_at)
           SELECT $1, u.id, 'learner', now() - interval '3 years' FROM u RETURNING user_id)
         INSERT INTO enrollments (organization_id, cohort_id, user_id, created_at)
         SELECT $1, $2, m.user_id, '2025-03-05T10:00:00Z' FROM m`,
        [R.id, K2],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[R.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t123-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ================================================================== who may see what
  describe("authorization", () => {
    it("the Reports page: owner, admin, coordinator allowed; assessor and learner refused", async () => {
      const expected: Record<string, string> = {
        owner: "ok",
        admin: "ok",
        coord: "ok",
        assessor: "forbidden",
        l1: "forbidden",
      };
      for (const [who, status] of Object.entries(expected)) {
        const r = await orgAccess.evaluateOrgAccess(
          session(who),
          R.slug,
          perms.TRAINING_PAGE_PERMISSIONS.reports,
        );
        expect(r.status, who).toBe(status);
      }
    });

    it("the My report page: learners only", async () => {
      for (const [who, status] of Object.entries({
        l1: "ok",
        owner: "forbidden",
        coord: "forbidden",
        assessor: "forbidden",
      })) {
        const r = await orgAccess.evaluateOrgAccess(
          session(who),
          R.slug,
          perms.TRAINING_PAGE_PERMISSIONS.myReport,
        );
        expect(r.status, who).toBe(status);
      }
    });

    it("another organization's reports: not found (indistinguishable from no organization)", async () => {
      for (const who of ["coordB", "lB"]) {
        for (const permission of [
          perms.TRAINING_PAGE_PERMISSIONS.reports,
          perms.TRAINING_PAGE_PERMISSIONS.myReport,
        ]) {
          const r = await orgAccess.evaluateOrgAccess(session(who), R.slug, permission);
          expect(r.status, `${who} ${permission}`).toBe("not-found");
        }
      }
      // A former member has no access either.
      const r = await orgAccess.evaluateOrgAccess(
        session("l4"),
        R.slug,
        perms.TRAINING_PAGE_PERMISSIONS.myReport,
      );
      expect(r.status).toBe("not-found");
    });

    it("every staff loader works for owner, admin and coordinator", async () => {
      for (const who of STAFF) {
        for (const load of allStaffLoaders(actor(who))) await expect(load()).resolves.toBeTruthy();
      }
    });

    it("the service refuses assessors and learners before reaching the database", async () => {
      for (const who of ["assessor", "l1"]) {
        for (const load of allStaffLoaders(actor(who))) {
          await expect(load()).rejects.toBeInstanceOf(errors.ForbiddenError);
        }
      }
      await expect(reports.getMyReport(actor("owner"))).rejects.toBeInstanceOf(
        errors.ForbiddenError,
      );
      await expect(reports.getMyReport(actor("assessor"))).rejects.toBeInstanceOf(
        errors.ForbiddenError,
      );
    });

    it("the database refuses too, even if the service check were bypassed (forged role)", async () => {
      for (const who of ["assessor", "l1"]) {
        for (const load of allStaffLoaders(actor(who, "coordinator"))) {
          await expect(load()).rejects.toBeInstanceOf(errors.ForbiddenError);
        }
      }
    });

    it("cross-tenant: another organization's staff with this organization's id get nothing", async () => {
      // coordB is a coordinator - of B. Forge R's id into the actor.
      const forged = actor("coordB", "coordinator", R);
      for (const load of allStaffLoaders(forged)) {
        const outcome = await load().then(
          (r) => JSON.stringify(r),
          (e: unknown) => e,
        );
        if (typeof outcome === "string") {
          for (const secret of [e1, e2, e3, e4, e5, "Ava Learner", "Alpha Program"]) {
            expect(outcome).not.toContain(secret);
          }
        } else {
          expect(outcome).toBeInstanceOf(errors.ForbiddenError);
        }
      }
      // And B's own reports never show R's data.
      const own = JSON.stringify(
        await Promise.all(allStaffLoaders(actor("coordB")).map((load) => load())),
      );
      for (const secret of [e1, e2, "Ava Learner", "Alpha Program", C.c1.number]) {
        expect(own).not.toContain(secret);
      }
      expect(own).toContain(eB);
    });

    it("My report: only the learner's own enrollments; there is no parameter to ask for another", async () => {
      const mine = await reports.getMyReport(actor("l2"));
      expect(mine.map((r) => r.enrollmentId)).toEqual([e2]);
      const ava = await reports.getMyReport(actor("l1"));
      expect(ava.map((r) => r.enrollmentId).sort()).toEqual([e1, e4].sort());
      // getMyReport has exactly one argument (the verified actor).
      expect(reports.getMyReport.length).toBe(1);
      // A learner of B forging R's id sees nothing of R.
      const forged = await reports.getMyReport(actor("lB", "learner", R)).then(
        (r) => r,
        () => [],
      );
      expect(forged).toEqual([]);
      // A former member (no membership row) gets nothing.
      const former = await reports
        .getMyReport({ user: { id: people.l4.id }, org: { id: R.id }, role: "learner" })
        .then(
          (r) => r,
          () => [],
        );
      expect(former).toEqual([]);
    });
  });

  // ================================================================== data
  describe("data", () => {
    it("completion: the summary and program rows are the database's own figures", async () => {
      const r = await reports.getCompletionReport(actor("coord"), DEFAULTS().completion);
      const raw = await direct("coord", "SELECT * FROM app.report_completion($1, NULL, NULL)", [
        R.id,
      ]);
      const sum = raw.find((x) => x.row_kind === "summary")!;
      expect(r.summary.totalEnrollments).toBe(sum.total_enrollments);
      expect(r.summary.totalLearners).toBe(sum.total_learners);
      expect(r.summary.eligibleEnrollments).toBe(sum.eligible_enrollments);
      expect(r.summary.completionPercent).toBe(sum.completion_percent);
      // Ava has two enrollments: learners are counted once (no double counting).
      expect(r.summary.totalEnrollments).toBe(35);
      expect(r.summary.totalLearners).toBe(34);
      expect(r.programs.map((p) => p.programName)).toEqual(["Alpha Program", "Beta Program"]);
      expect(r.organizationName).toBe(`T123 ${R.slug}`);
      expect(r.generatedAt).toBeInstanceOf(Date);
    });

    it("completion: program and cohort filters reach the function", async () => {
      const byProgram = await reports.getCompletionReport(actor("coord"), { program: P2 });
      expect(byProgram.summary.totalEnrollments).toBe(31);
      expect(byProgram.programs.map((p) => p.programId)).toEqual([P2]);
      const byCohort = await reports.getCompletionReport(actor("coord"), { cohort: K1 });
      expect(byCohort.summary.totalEnrollments).toBe(4);
      // Another organization's program: empty, never an error that confirms it exists.
      const foreign = await reports.getCompletionReport(actor("coord"), { program: PB });
      expect(foreign.summary.totalEnrollments).toBe(0);
      expect(foreign.programs).toEqual([]);
    });

    it("cohorts: filters, sorting, totals and calendar dates as exact text", async () => {
      const all = await reports.getCohortReport(actor("coord"), DEFAULTS().cohorts);
      expect(all.total).toBe(2);
      const k1 = all.items.find((c) => c.cohortId === K1)!;
      expect(k1.startDate).toBe("2026-01-31");
      expect(k1.endDate).toBe("2026-12-31");
      expect(k1.totalLearners).toBe(4);
      expect(typeof k1.avgRequirementsMet === "number" || k1.avgRequirementsMet === null).toBe(
        true,
      );
      const completed = await reports.getCohortReport(actor("coord"), {
        ...DEFAULTS().cohorts,
        cohortStatus: "completed",
      });
      expect(completed.items.map((c) => c.cohortId)).toEqual([K2]);
      expect(completed.total).toBe(1);
      const onlyK1 = await reports.getCohortReport(actor("coord"), {
        ...DEFAULTS().cohorts,
        cohort: K1,
      });
      expect(onlyK1.items.map((c) => c.cohortId)).toEqual([K1]);
      const byProgram = await reports.getCohortReport(actor("coord"), {
        ...DEFAULTS().cohorts,
        program: P2,
        sort: "name_asc",
      });
      expect(byProgram.items.map((c) => c.cohortId)).toEqual([K2]);
    });

    it("learners: eligibility, dates and certificates come from the database unchanged", async () => {
      const r = await reports.getLearnerReport(actor("coord"), {
        ...DEFAULTS().learners,
        cohort: K1,
      });
      const raw = await direct(
        "coord",
        `SELECT * FROM app.report_learners($1, NULL, $2, NULL, 'all', 'all', 'all', 'all',
                                           'learner_asc', 100, 0)`,
        [R.id, K1],
      );
      expect(r.total).toBe(4);
      expect(r.items.map((x) => [x.enrollmentId, x.eligibilityStatus])).toEqual(
        raw.map((x) => [x.enrollment_id, x.eligibility_status]),
      );
      const byId = Object.fromEntries(r.items.map((x) => [x.enrollmentId, x]));
      expect(byId[e1]).toMatchObject({
        eligibilityStatus: "eligible",
        approvedMinutes: 600,
        pendingMinutes: 60,
        requiredMinutes: 600,
        enrolledOn: "2026-02-01",
        certificateStatus: "valid",
        certificateNumber: C.c1.number,
      });
      expect(byId[e2]).toMatchObject({
        eligibilityStatus: "requirements_not_met",
        enrolledOn: "2026-02-02",
        completedOn: "2026-10-01",
        certificateStatus: "revoked",
      });
      expect(byId[e3]).toMatchObject({
        eligibilityStatus: "withdrawn",
        withdrawnOn: "2026-04-01",
        withdrawalReason: "staff",
      });
      // The former member: no name, no email.
      expect(byId[e5]).toMatchObject({ learnerName: null, learnerEmail: null });
      // Every date is exact calendar-day text, never a Date.
      for (const x of r.items) {
        for (const d of [x.enrolledOn, x.completedOn, x.withdrawnOn, x.certificateExpiresOn]) {
          expect(d === null || /^\d{4}-\d{2}-\d{2}$/.test(d)).toBe(true);
        }
      }
    });

    it("learners: status filters and the search are applied by the database", async () => {
      const d = DEFAULTS().learners;
      const eligible = await reports.getLearnerReport(actor("coord"), {
        ...d,
        eligibility: "eligible",
      });
      expect(eligible.items.map((x) => x.enrollmentId)).toEqual([e1]);
      expect(eligible.total).toBe(1);
      const withdrawn = await reports.getLearnerReport(actor("coord"), {
        ...d,
        enrollmentStatus: "withdrawn",
      });
      expect(withdrawn.items.map((x) => x.enrollmentId)).toEqual([e3]);
      const expiredCert = await reports.getLearnerReport(actor("coord"), {
        ...d,
        certificateStatus: "expired",
      });
      expect(expiredCert.items.map((x) => x.enrollmentId)).toEqual([e4]);
      const search = await reports.getLearnerReport(actor("coord"), { ...d, learner: "ava" });
      expect(search.items.map((x) => x.enrollmentId).sort()).toEqual([e1, e4].sort());
      const noReq = await reports.getLearnerReport(actor("coord"), {
        ...d,
        program: P2,
        eligibility: "no_requirements",
        pageSize: 100,
      });
      expect(noReq.total).toBe(31);
    });

    it("paging: the total is ALL matching rows, never the page's row count", async () => {
      const d = { ...DEFAULTS().learners, sort: "learner_asc" as const };
      const p1 = await reports.getLearnerReport(actor("coord"), d);
      expect(p1.items).toHaveLength(25);
      expect(p1.total).toBe(35);
      expect(p1.hasNext).toBe(true);
      expect(p1.hasPrevious).toBe(false);
      const p2 = await reports.getLearnerReport(actor("coord"), { ...d, page: 2 });
      expect(p2.items).toHaveLength(10);
      expect(p2.total).toBe(35);
      expect(p2.hasNext).toBe(false);
      expect(p2.hasPrevious).toBe(true);
      // No duplicates and no gaps across the two pages.
      const ids = new Set([...p1.items, ...p2.items].map((x) => x.enrollmentId));
      expect(ids.size).toBe(35);
      // Past the end: empty (the page explains it).
      const p9 = await reports.getLearnerReport(actor("coord"), { ...d, page: 9 });
      expect(p9.items).toEqual([]);
      expect(p9.hasNext).toBe(false);
      // At most 100 rows per page.
      const big = await reports.getLearnerReport(actor("coord"), { ...d, pageSize: 100 });
      expect(big.items).toHaveLength(35);
      await expect(
        reports.getLearnerReport(actor("coord"), { ...d, pageSize: 101 }),
      ).rejects.toBeInstanceOf(errors.ValidationError);
    });

    it("hours summary: only approved minutes are approved; the other statuses stay separate", async () => {
      const r = await reports.getHoursSummaryReport(actor("coord"), {
        ...DEFAULTS().hours,
        learner: "Ava",
      });
      const rows = r.items.filter((x) => x.enrollmentId === e1);
      const by = Object.fromEntries(rows.map((x) => [x.category, x]));
      expect(by.classroom).toMatchObject({
        approvedMinutes: 600,
        revokedMinutes: 90,
        pendingMinutes: 0,
      });
      expect(by.online).toMatchObject({ approvedMinutes: 0, pendingMinutes: 60 });
      expect(by.other).toMatchObject({
        approvedMinutes: 0,
        rejectedMinutes: 30,
        withdrawnMinutes: 15,
      });
      expect(rows.reduce((n, x) => n + x.approvedMinutes, 0)).toBe(600);
      const online = await reports.getHoursSummaryReport(actor("coord"), {
        ...DEFAULTS().hours,
        category: "online",
      });
      expect(online.items.map((x) => x.category)).toEqual(["online"]);
      expect(online.total).toBe(1);
    });

    it("hours entries: status, category and date filters; activity dates as exact text", async () => {
      const d = DEFAULTS().entries;
      const all = await reports.getHoursEntryReport(actor("coord"), { ...d, program: P1 });
      expect(all.total).toBe(6);
      const pending = await reports.getHoursEntryReport(actor("coord"), {
        ...d,
        status: "submitted",
      });
      expect(pending.items.map((x) => [x.hourEntryId, x.status])).toEqual([
        [H.pending, "submitted"],
      ]);
      const approvedDay = await reports.getHoursEntryReport(actor("coord"), {
        ...d,
        approvedFrom: "2026-03-05",
        approvedTo: "2026-03-05",
      });
      expect(approvedDay.items.map((x) => x.hourEntryId)).toEqual([H.approved]);
      expect(approvedDay.items[0].activityDate).toBe("2026-03-01");
      expect(approvedDay.items[0].reviewedAt).toBeInstanceOf(Date);
      // The approval filter never returns entries that are not (or no longer) approved.
      const april = await reports.getHoursEntryReport(actor("coord"), {
        ...d,
        approvedFrom: "2026-04-01",
        approvedTo: "2026-04-30",
      });
      expect(april.items).toEqual([]);
      const submittedJune = await reports.getHoursEntryReport(actor("coord"), {
        ...d,
        submittedFrom: "2026-06-01",
        submittedTo: "2026-06-01",
      });
      expect(submittedJune.items.map((x) => x.hourEntryId)).toEqual([H.pending]);
      const revoked = await reports.getHoursEntryReport(actor("coord"), {
        ...d,
        status: "revoked",
      });
      expect(revoked.items[0]).toMatchObject({ hourEntryId: H.revoked, status: "revoked" });
      expect(revoked.items[0].revokedAt).toBeInstanceOf(Date);
    });

    it("certificates: statuses match the database; issue dates are exact UTC days", async () => {
      const r = await reports.getCertificateReport(actor("coord"), DEFAULTS().certificates);
      const raw = await direct(
        "coord",
        `SELECT certificate_id, status FROM app.report_certificates($1, 'all', NULL, NULL, NULL,
                NULL, NULL, NULL, NULL, 'issued_desc', 100, 0)`,
        [R.id],
      );
      expect(r.items.map((x) => [x.certificateId, x.status])).toEqual(
        raw.map((x) => [x.certificate_id, x.status]),
      );
      const by = Object.fromEntries(r.items.map((x) => [x.certificateId, x]));
      expect(by[C.c1.id]).toMatchObject({ status: "expiring_30", issuedOn: "2026-11-01" });
      expect(by[C.c2.id]).toMatchObject({ status: "revoked", daysRemaining: null });
      expect(by[C.c3.id]).toMatchObject({ status: "expired" });
      const revoked = await reports.getCertificateReport(actor("coord"), {
        ...DEFAULTS().certificates,
        status: "revoked",
      });
      expect(revoked.items.map((x) => x.certificateId)).toEqual([C.c2.id]);
      const issuedDay = await reports.getCertificateReport(actor("coord"), {
        ...DEFAULTS().certificates,
        issuedFrom: "2026-11-01",
        issuedTo: "2026-11-01",
      });
      expect(issuedDay.items.map((x) => x.certificateId)).toEqual([C.c1.id]);
      const byProgram = await reports.getCertificateReport(actor("coord"), {
        ...DEFAULTS().certificates,
        program: P2,
      });
      expect(byProgram.items.map((x) => x.certificateId)).toEqual([C.c3.id]);
    });

    it("My report: the learner's own figures, dates as text", async () => {
      const r = await reports.getMyReport(actor("l1"));
      const by = Object.fromEntries(r.map((x) => [x.enrollmentId, x]));
      expect(by[e1]).toMatchObject({
        programName: "Alpha Program",
        enrolledOn: "2026-02-01",
        approvedMinutes: 600,
        pendingMinutes: 60,
        eligibilityStatus: "eligible",
        certificateStatus: "valid",
      });
      expect(by[e4]).toMatchObject({ eligibilityStatus: "no_requirements" });
    });

    it("nothing private is ever returned (notes, reasons, verification codes)", async () => {
      const everything = JSON.stringify([
        ...(await Promise.all(allStaffLoaders(actor("owner")).map((load) => load()))),
        await reports.getHoursEntryReport(actor("owner"), {
          ...DEFAULTS().entries,
          pageSize: 100,
        }),
        await reports.getMyReport(actor("l1")),
        await reports.getMyReport(actor("l2")),
      ]);
      for (const secret of [
        "Private",
        C.c1.code,
        C.c2.code,
        C.c3.code,
        "verification",
        "storage",
      ]) {
        expect(everything).not.toContain(secret);
      }
    });

    it("10-year date ranges: exactly 10 years works end to end; more is refused", async () => {
      const e = DEFAULTS().entries;
      const c = DEFAULTS().certificates;
      // Exactly 10 years (inclusive) - real results from the database.
      const entries = await reports.getHoursEntryReport(actor("coord"), {
        ...e,
        approvedFrom: "2016-03-05",
        approvedTo: "2026-03-05",
      });
      // Both entries approved in the range (on 2026-03-04 and 2026-03-05).
      expect(entries.items.map((x) => x.hourEntryId).sort()).toEqual(
        [H.approved, H.e2approved].sort(),
      );
      const submitted = await reports.getHoursEntryReport(actor("coord"), {
        ...e,
        submittedFrom: "2016-06-01",
        submittedTo: "2026-06-01",
        status: "submitted",
      });
      expect(submitted.items.map((x) => x.hourEntryId)).toEqual([H.pending]);
      const issued = await reports.getCertificateReport(actor("coord"), {
        ...c,
        issuedFrom: "2016-11-01",
        issuedTo: "2026-11-01",
      });
      expect(issued.items.map((x) => x.certificateId).sort()).toEqual(
        [C.c1.id, C.c2.id, C.c3.id].sort(),
      );
      // One day more than 10 years: refused, for every range.
      for (const [load, q] of [
        [
          reports.getHoursEntryReport,
          { ...e, submittedFrom: "2016-06-01", submittedTo: "2026-06-02" },
        ],
        [
          reports.getHoursEntryReport,
          { ...e, approvedFrom: "2016-03-05", approvedTo: "2026-03-06" },
        ],
        [reports.getCertificateReport, { ...c, issuedFrom: "2016-11-01", issuedTo: "2026-11-02" }],
        [
          reports.getCertificateReport,
          { ...c, expiresFrom: "2020-01-01", expiresTo: "2030-01-02" },
        ],
      ] as const) {
        await expect(
          (load as (a: unknown, q: unknown) => Promise<unknown>)(actor("coord"), q),
        ).rejects.toBeInstanceOf(errors.ValidationError);
      }
    });

    it("invalid input is refused before the database is called", async () => {
      await expect(
        reports.getCohortReport(actor("coord"), {
          ...DEFAULTS().cohorts,
          cohortStatus: "bogus" as never,
        }),
      ).rejects.toBeInstanceOf(errors.ValidationError);
      await expect(
        reports.getHoursEntryReport(actor("coord"), {
          ...DEFAULTS().entries,
          submittedFrom: "2026-05-02",
          submittedTo: "2026-05-01",
        }),
      ).rejects.toBeInstanceOf(errors.ValidationError);
      await expect(
        reports.getCompletionReport(actor("coord"), { program: "not-a-uuid" }),
      ).rejects.toBeInstanceOf(errors.ValidationError);
    });
  });
});
