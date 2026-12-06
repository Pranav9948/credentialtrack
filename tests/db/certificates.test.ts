import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 11.6: certificate issuance (drizzle/0030_certificate_issuance.sql).
 *
 * Every case builds REAL rows through the real services, then issues through
 * app.issue_certificate - directly as the application role (to see the exact database errors)
 * and through the TypeScript service. Races use separate PostgreSQL connections with
 * uncommitted transactions, and wait until PostgreSQL reports the second one is blocked on a
 * lock before letting the first one finish - so the interleaving is real, not timing luck.
 */
describe.skipIf(!hasTestDatabase)("certificate issuance (real database)", () => {
  type Assessment = import("@/server/training/assessments").Assessment;
  let req: typeof import("@/server/training/requirements");
  let asm: typeof import("@/server/training/assessments");
  let att: typeof import("@/server/training/assessment-attempts");
  let hours: typeof import("@/server/training/hours");
  let comp: typeof import("@/server/training/completions");
  let enr: typeof import("@/server/training/enrollments");
  let cert: typeof import("@/server/training/certificates");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  interface Person {
    id: string;
    org: { id: string; slug: string };
    role: "owner" | "admin" | "coordinator" | "assessor" | "learner";
  }
  const A = { id: randomUUID(), slug: `t116-${run}-a` };
  const B = { id: randomUUID(), slug: `t116-${run}-b` };
  const people: Record<string, Person> = {};
  const ONE = [{ name: "Only", maxPoints: 10 }];
  const NUMBER = /^CT-\d{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
  const CODE = /^[0-9A-F]{4}(-[0-9A-F]{4}){5}$/;
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  let today: string;

  const actor = (who: string) => ({
    user: { id: people[who].id },
    org: { id: people[who].org.id },
    role: people[who].role,
  });

  async function addPerson(who: string, role: Person["role"], org = A) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t116-${run}-${who}`,
      `t116-${run}-${who}@example.com`,
      `T116 ${who}`,
    ]);
    // Memberships one year old, so backdated enrollments still belong to the current membership.
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(
      "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '1 year')",
      [org.id, id, role],
    );
    await q("COMMIT");
    people[who] = { id, org, role };
  }

  interface Program {
    id: string;
    cohort: string;
    course: string;
    module: string;
  }
  /** A fresh program (own requirements) with one active cohort, one course and one module. */
  async function newProgram(validityMonths: number | null = null, org = A): Promise<Program> {
    const p = {
      id: randomUUID(),
      cohort: randomUUID(),
      course: randomUUID(),
      module: randomUUID(),
    };
    await q(
      `INSERT INTO programs (id, organization_id, name, status, certificate_title,
                             certificate_validity_months)
       VALUES ($1,$2,$3,'active','Certificate of Clinical Competence',$4)`,
      [p.id, org.id, `Program ${p.id.slice(0, 8)}`, validityMonths],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position, status)
       VALUES ($1,$2,$3,'Clinical foundations',0,'active')`,
      [p.course, org.id, p.id],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position, status)
       VALUES ($1,$2,$3,'Infection control',0,'active')`,
      [p.module, org.id, p.course],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'K', current_date - 30, current_date + 30, 'active')`,
      [p.cohort, org.id, p.id],
    );
    return p;
  }

  let learners = 0;
  /** A new learner enrolled in the program's cohort; returns [who, enrollment id]. */
  async function newLearner(p: Program, org = A): Promise<[string, string]> {
    const who = `l${++learners}`;
    await addPerson(who, "learner", org);
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      org === A ? people.owner.id : people.ownerB.id,
      org.id,
    ]);
    const { rows } = await q(
      "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
      [org.id, p.cohort, people[who].id],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
    return [who, rows[0].id];
  }

  const log = (who: string, enrollmentId: string, minutes: number, category = "other") =>
    hours.logHours(actor(who), enrollmentId, {
      activityDate: today,
      minutes,
      description: "Ward round",
      category: category as "other",
    });
  /** Logs and approves; returns the entry id. */
  const approved = async (who: string, e: string, minutes: number, category = "other") => {
    const entry = await log(who, e, minutes, category);
    await hours.reviewHours(actor("coord"), entry.id, "approved", null);
    return entry.id;
  };
  const newAssessment = (p: Program): Promise<Assessment> =>
    asm.createAssessment(actor("coord"), p.id, {
      title: `Assessment ${randomUUID().slice(0, 8)}`,
      passMark: 70,
      maxAttempts: 6,
      criteria: ONE,
    });
  const record = (e: string, a: Assessment, points: number) =>
    att.recordAttempt(actor("coord"), e, a.id, {
      scores: [{ criterionId: a.criteria[0].id, points }],
    });
  /** A program requiring 1 approved hour and a learner who meets it. */
  async function eligibleLearner(validityMonths: number | null = null) {
    const p = await newProgram(validityMonths);
    await req.setMinimumHours(actor("coord"), p.id, 1);
    const [who, e] = await newLearner(p);
    const entry = await approved(who, e, 60);
    return { p, who, e, entry };
  }

  /** One application-role transaction; always rolled back unless `commit`. */
  async function asApp<T>(
    who: string | null,
    fn: (db: pg.PoolClient) => Promise<T>,
    commit = false,
  ): Promise<T> {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (who) {
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [people[who].id, people[who].org.id],
        );
      }
      const result = await fn(db);
      if (commit) await db.query("COMMIT");
      return result;
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  /** app.issue_certificate as `who`, committed. Rows (0 or 1). */
  const issue = (who: string | null, orgId: string, e: string) =>
    asApp(
      who,
      (db) =>
        db.query("SELECT * FROM app.issue_certificate($1, $2)", [orgId, e]).then((r) => r.rows),
      true,
    );
  const refusal = (who: string, e: string, orgId = people[who].org.id) =>
    issue(who, orgId, e).then(
      () => {
        throw new Error("expected a refusal");
      },
      (err: { code?: string; message?: string; constraint?: string }) => ({
        code: err.code,
        message: err.message,
        constraint: err.constraint,
      }),
    );
  const certificatesOf = (e: string) =>
    q("SELECT * FROM certificates WHERE enrollment_id = $1 ORDER BY issued_at, created_at", [
      e,
    ]).then((r) => r.rows);

  /** A held (uncommitted) application-role transaction on its own connection. */
  async function session(who: string) {
    const c = new pg.Client({ connectionString: TEST_DB.app });
    await c.connect();
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
      [people[who].id, people[who].org.id],
    );
    const pid: number = (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    return {
      c,
      pid,
      commit: () => c.query("COMMIT"),
      end: async () => {
        await c.query("ROLLBACK").catch(() => {});
        await c.end();
      },
    };
  }
  /** Resolves once PostgreSQL reports the backend waiting for a lock. */
  async function blockedOnLock(pid: number) {
    for (let i = 0; i < 200; i++) {
      const { rows } = await q("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [
        pid,
      ]);
      if (rows[0]?.wait_event_type === "Lock") return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`backend ${pid} never waited for a lock`);
  }
  /** Starts an issuance on a held session; settles to rows or the error. */
  const startIssue = (s: Awaited<ReturnType<typeof session>>, orgId: string, e: string) =>
    s.c
      .query("SELECT * FROM app.issue_certificate($1, $2)", [orgId, e])
      .then((r) => ({ rows: r.rows, error: null as null | { code?: string; message?: string } }))
      .catch((error: { code?: string; message?: string }) => ({ rows: [], error }));

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    req = await import("@/server/training/requirements");
    asm = await import("@/server/training/assessments");
    att = await import("@/server/training/assessment-attempts");
    hours = await import("@/server/training/hours");
    comp = await import("@/server/training/completions");
    enr = await import("@/server/training/enrollments");
    cert = await import("@/server/training/certificates");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 4 });

    const ownerId = randomUUID();
    const ownerBId = randomUUID();
    for (const [id, who] of [
      [ownerId, "owner"],
      [ownerBId, "ownerB"],
    ]) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        id,
        `t116-${run}-${who}`,
        `t116-${run}-${who}@example.com`,
        `T116 ${who}`,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES
         ($1,$2,'T116 A',$5), ($3,$4,'T116 B',$6)`,
      [A.id, A.slug, B.id, B.slug, ownerId, ownerBId],
    );
    for (const [id, who, org] of [
      [ownerId, "owner", A],
      [ownerBId, "ownerB", B],
    ] as const) {
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '1 year')",
        [org.id, id],
      );
      people[who] = { id, org, role: "owner" };
    }
    await addPerson("admin", "admin");
    await addPerson("coord", "coordinator");
    await addPerson("assessor", "assessor");
    today = (await q("SELECT current_date::text AS d")).rows[0].d;
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t116-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ---------------------------------------------------------------- structure and security
  describe("functions, privileges and row-level security", () => {
    it("trusted functions: helper-role owner, SECURITY DEFINER, fixed search_path, no PUBLIC EXECUTE", async () => {
      const { rows } = await q(
        `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
                p.proacl::text AS acl,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app'
            AND p.proname IN ('issue_certificate', 'certificate_expiry', 'certificate_state',
                              'certificate_random_bytes', 'new_certificate_number',
                              'new_certificate_code', 'certificates_guard')
          ORDER BY p.proname`,
      );
      expect(rows.map((r) => r.proname)).toEqual([
        "certificate_expiry",
        "certificate_random_bytes",
        "certificate_state",
        "certificates_guard",
        "issue_certificate",
        "new_certificate_code",
        "new_certificate_number",
      ]);
      for (const r of rows) {
        expect(r, r.proname).toMatchObject({
          owner: "credentialtrack_rls",
          prosecdef: true,
          proconfig: ["search_path=pg_catalog"],
        });
        expect(r.acl, r.proname).not.toMatch(/(^|[{,])=X/);
      }
      // The app role may only issue and read the derived state; never generate numbers/codes.
      const app = Object.fromEntries(rows.map((r) => [r.proname, r.app]));
      expect(app).toEqual({
        certificate_expiry: false,
        certificate_random_bytes: false,
        certificate_state: true,
        certificates_guard: false,
        issue_certificate: true,
        new_certificate_code: false,
        new_certificate_number: false,
      });
    });

    it("lock grants: the helper role gets UPDATE on status ONLY; the app role gains nothing", async () => {
      // Every column-level UPDATE privilege on the two tables, per role (direct grants only).
      const cols = async (role: string, table: string) =>
        (
          await q(
            `SELECT a.attname FROM pg_attribute a
              WHERE a.attrelid = $2::regclass AND a.attnum > 0 AND NOT a.attisdropped
                AND has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE')
              ORDER BY a.attname`,
            [role, table],
          )
        ).rows.map((r) => r.attname);
      expect(await cols("credentialtrack_rls", "public.programs")).toEqual(["status"]);
      expect(await cols("credentialtrack_rls", "public.credential_requirements")).toEqual([
        "status",
      ]);
      // The application role: exactly what 0007 / 0012 / 0028 already granted - unchanged.
      expect(await cols("credentialtrack_app", "public.programs")).toEqual([
        "certificate_title",
        "certificate_validity_months",
        "code",
        "description",
        "name",
        "status",
      ]);
      expect(await cols("credentialtrack_app", "public.credential_requirements")).toEqual([
        "min_days",
        "min_minutes",
        "status",
      ]);
      const t = await q(
        `SELECT has_table_privilege('credentialtrack_rls', 'public.programs', 'INSERT') AS p_ins,
                has_table_privilege('credentialtrack_rls', 'public.programs', 'DELETE') AS p_del,
                has_table_privilege('credentialtrack_rls', 'public.credential_requirements', 'INSERT') AS r_ins,
                has_table_privilege('credentialtrack_rls', 'public.credential_requirements', 'DELETE') AS r_del,
                pg_has_role('credentialtrack_app', 'credentialtrack_rls', 'MEMBER') AS app_is_rls,
                (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'credentialtrack_rls') AS rls_login`,
      );
      expect(t.rows[0]).toEqual({
        p_ins: false,
        p_del: false,
        r_ins: false,
        r_del: false,
        app_is_rls: false,
        rls_login: false,
      });
      // The app role still cannot change another organization's program status (RLS), and a
      // learner cannot change any (RLS) - the new grant does not touch the app role's path.
      const p = await newProgram();
      const changed = (who: string) =>
        asApp(who, (db) =>
          db
            .query("UPDATE programs SET status = 'archived' WHERE id = $1", [p.id])
            .then((r) => r.rowCount),
        );
      expect(await changed("ownerB")).toBe(0);
      const [learner] = await newLearner(p);
      expect(await changed(learner)).toBe(0);
    });

    it("forced RLS; the app role may read (not the code or reason) and never write", async () => {
      const { rows } = await q(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
          WHERE oid = 'public.certificates'::regclass`,
      );
      expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const priv = await q(
        `SELECT has_table_privilege('credentialtrack_app', 'public.certificates', 'INSERT') AS ins,
                has_table_privilege('credentialtrack_app', 'public.certificates', 'UPDATE') AS upd,
                has_table_privilege('credentialtrack_app', 'public.certificates', 'DELETE') AS del,
                has_column_privilege('credentialtrack_app', 'public.certificates',
                                     'verification_code', 'SELECT') AS code,
                has_column_privilege('credentialtrack_app', 'public.certificates',
                                     'revocation_reason', 'SELECT') AS reason,
                has_column_privilege('credentialtrack_app', 'public.certificates',
                                     'certificate_number', 'SELECT') AS number`,
      );
      expect(priv.rows[0]).toEqual({
        ins: false,
        upd: false,
        del: false,
        code: false,
        reason: false,
        number: true,
      });
    });
  });

  // ---------------------------------------------------------------------- issuing
  describe("issuing", () => {
    it("1. success: one valid certificate with safe fields, snapshot and audit", async () => {
      const { p, e, who } = await eligibleLearner(12);
      const rows = await issue("coord", A.id, e);
      expect(rows).toHaveLength(1);
      const r = rows[0];
      expect(Object.keys(r).sort()).toEqual(
        [
          "certificate_id",
          "certificate_number",
          "certificate_title",
          "expires_at",
          "issued_at",
        ].sort(),
      );
      expect(r.certificate_number).toMatch(NUMBER);
      expect(r.certificate_number.slice(3, 7)).toBe(String(r.issued_at.getUTCFullYear()));
      expect(r.certificate_title).toBe("Certificate of Clinical Competence");
      const [row] = await certificatesOf(e);
      expect(row).toMatchObject({
        id: r.certificate_id,
        organization_id: A.id,
        enrollment_id: e,
        learner_user_id: people[who].id,
        program_id: p.id,
        status: "valid",
        issued_by_user_id: people.coord.id,
        revoked_at: null,
      });
      expect(row.verification_code).toMatch(CODE);
      // The verification code never contains ids or the number.
      for (const v of [A.id, e, people[who].id, p.id, r.certificate_id]) {
        expect(row.verification_code.replace(/-/g, "").toLowerCase()).not.toContain(
          v.replace(/-/g, "").slice(0, 8),
        );
      }
      // The service maps the same function (another enrollment).
      const other = await eligibleLearner();
      const viaService = await cert.issueCertificate(actor("admin"), other.e);
      expect(viaService).toMatchObject({
        number: expect.stringMatching(NUMBER),
        title: "Certificate of Clinical Competence",
        expiresAt: null,
      });
      expect(viaService.issuedAt).toBeInstanceOf(Date);
      expect(viaService).not.toHaveProperty("verificationCode");
    });

    it("2. refused: minimum hours not met (exact boundary)", async () => {
      const p = await newProgram();
      await req.setMinimumHours(actor("coord"), p.id, 2);
      const [who, e] = await newLearner(p);
      await approved(who, e, 119);
      await log(who, e, 60); // submitted, never counts
      expect(await refusal("coord", e)).toMatchObject({
        code: "23514",
        message: "Not all requirements are met",
      });
      await approved(who, e, 1);
      expect(await issue("coord", A.id, e)).toHaveLength(1);
    });

    it("3. refused: category hours not met (other categories never count)", async () => {
      const p = await newProgram();
      await req.setCategoryHours(actor("coord"), p.id, "practical", 1);
      const [who, e] = await newLearner(p);
      await approved(who, e, 600, "classroom");
      expect(await refusal("coord", e)).toMatchObject({ code: "23514" });
      await approved(who, e, 60, "practical");
      expect(await issue("coord", A.id, e)).toHaveLength(1);
    });

    it("4. refused: assessment not passed (failed and voided passes do not count)", async () => {
      const p = await newProgram();
      const a = await newAssessment(p);
      await req.addAssessmentRequirement(actor("coord"), p.id, a.id);
      const [, e] = await newLearner(p);
      await record(e, a, 6);
      const pass = await record(e, a, 9);
      await att.voidAttempt(actor("coord"), pass.id, "Recorded in error");
      expect(await refusal("coord", e)).toMatchObject({
        code: "23514",
        message: "Not all requirements are met",
      });
      await record(e, a, 7);
      expect(await issue("coord", A.id, e)).toHaveLength(1);
    });

    it("5. refused: course not completed", async () => {
      const p = await newProgram();
      await req.addCourseRequirement(actor("coord"), p.id, p.course);
      const [, e] = await newLearner(p);
      expect(await refusal("coord", e)).toMatchObject({ code: "23514" });
      await comp.recordCompletion(actor("coord"), e, { kind: "course", courseId: p.course });
      expect(await issue("coord", A.id, e)).toHaveLength(1);
    });

    it("6. refused: module not completed (a revoked completion does not count)", async () => {
      const p = await newProgram();
      await req.addModuleRequirement(actor("coord"), p.id, p.module);
      const [, e] = await newLearner(p);
      const c = await comp.recordCompletion(actor("coord"), e, {
        kind: "module",
        moduleId: p.module,
      });
      await comp.revokeCompletion(actor("coord"), c.id);
      expect(await refusal("coord", e)).toMatchObject({ code: "23514" });
      await comp.recordCompletion(actor("coord"), e, { kind: "module", moduleId: p.module });
      expect(await issue("coord", A.id, e)).toHaveLength(1);
    });

    it("7. refused: minimum programme duration not reached", async () => {
      const p = await newProgram();
      await req.setMinimumDuration(actor("coord"), p.id, 30);
      const [, e] = await newLearner(p);
      const backdate = async (interval: string) => {
        await q("BEGIN");
        await q("SET LOCAL session_replication_role = replica");
        await q("UPDATE enrollments SET created_at = now() - $2::interval WHERE id = $1", [
          e,
          interval,
        ]);
        await q("COMMIT");
      };
      await backdate("29 days 23 hours");
      expect(await refusal("coord", e)).toMatchObject({ code: "23514" });
      await backdate("30 days 1 minute");
      expect(await issue("coord", A.id, e)).toHaveLength(1);
    });

    it("8. refused: withdrawn enrollment (even with every requirement met); completed is fine", async () => {
      const { e } = await eligibleLearner();
      await enr.withdrawEnrollment(actor("coord"), e, {});
      expect(await refusal("coord", e)).toMatchObject({
        code: "23514",
        message: "Withdrawn enrollments cannot receive a certificate",
      });
      expect(await certificatesOf(e)).toEqual([]);
      const done = await eligibleLearner();
      await enr.completeEnrollment(actor("coord"), done.e);
      expect(await issue("coord", A.id, done.e)).toHaveLength(1);
    });

    it("9. refused: program without requirements", async () => {
      const p = await newProgram();
      const [, e] = await newLearner(p);
      expect(await refusal("coord", e)).toMatchObject({
        code: "23514",
        message: "This program has no requirements, so no certificate can be issued",
      });
      // ... also after its only requirement is removed.
      const r = await req.setMinimumHours(actor("coord"), p.id, 1);
      await req.removeRequirement(actor("coord"), r.id);
      expect(await refusal("coord", e)).toMatchObject({ code: "23514" });
      expect(await certificatesOf(e)).toEqual([]);
    });

    it("10. a caller cannot claim eligibility: no such parameter, no write path", async () => {
      const p = await newProgram();
      await req.setMinimumHours(actor("coord"), p.id, 10);
      const [who, e] = await newLearner(p);
      await approved(who, e, 30);
      // There is no "eligible" argument to pass.
      await expect(
        asApp("coord", (db) =>
          db.query("SELECT * FROM app.issue_certificate($1, $2, true)", [A.id, e]),
        ),
      ).rejects.toMatchObject({ code: "42883" });
      // Writing a certificate row directly is refused (no privilege).
      await expect(
        asApp("coord", (db) =>
          db.query(
            `INSERT INTO certificates (organization_id, enrollment_id, learner_user_id, program_id,
                                       certificate_number, verification_code, title, issued_at,
                                       requirements_snapshot)
             VALUES ($1,$2,$3,$4,'CT-2026-AAAA-AAAA','AAAA-AAAA-AAAA-AAAA-AAAA-AAAA','x',now(),
                     '{"eligible":true}')`,
            [A.id, e, people[who].id, p.id],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      // The service takes only the enrollment id: the database decides.
      await expect(cert.issueCertificate(actor("coord"), e)).rejects.toMatchObject({
        code: "RULE_VIOLATION",
        message: "Not all requirements are met yet, so no certificate can be issued.",
      });
      expect(await certificatesOf(e)).toEqual([]);
    });

    it("11. duplicate issuance is refused while a valid certificate exists", async () => {
      const { e } = await eligibleLearner();
      await issue("coord", A.id, e);
      expect(await refusal("admin", e)).toMatchObject({
        code: "23505",
        message: "This enrollment already has a valid certificate",
        constraint: "certificates_one_valid_key",
      });
      await expect(cert.issueCertificate(actor("owner"), e)).rejects.toMatchObject({
        code: "CONFLICT",
        message: "This enrollment already has a valid certificate.",
      });
      expect(await certificatesOf(e)).toHaveLength(1);
    });

    it("refuses anything but READ COMMITTED (the lock-then-recheck needs fresh snapshots)", async () => {
      const { e } = await eligibleLearner();
      const db = await appPool.connect();
      try {
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [people.coord.id, A.id],
        );
        await expect(
          db.query("SELECT * FROM app.issue_certificate($1, $2)", [A.id, e]),
        ).rejects.toMatchObject({ code: "0A000" });
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
      expect(await certificatesOf(e)).toEqual([]);
    });
  });

  // ------------------------------------------------------------- number and code
  describe("certificate number and verification code", () => {
    it("13. unique by constraint; many issuances never repeat; a collision retries safely", async () => {
      const { rows: cons } = await q(
        `SELECT conname, contype FROM pg_constraint
          WHERE conrelid = 'public.certificates'::regclass AND contype = 'u' ORDER BY conname`,
      );
      expect(cons.map((c) => c.conname)).toEqual([
        "certificates_number_key",
        // Stage 11.7 (0031): (organization_id, id) - target of the documents' composite FK.
        "certificates_organization_id_id_key",
        "certificates_verification_code_key",
      ]);
      const numbers = new Set<string>();
      for (let i = 0; i < 12; i++) {
        const { e } = await eligibleLearner();
        numbers.add((await issue("coord", A.id, e))[0].certificate_number);
      }
      expect(numbers.size).toBe(12);
      const codes = await q(
        "SELECT count(*)::int AS n, count(DISTINCT verification_code)::int AS d FROM certificates",
      );
      expect(codes.rows[0].n).toBe(codes.rows[0].d);
      // Generated values only ever use the documented alphabets.
      const gen = await q(
        `SELECT app.new_certificate_number(now()) AS n, app.new_certificate_code() AS c
           FROM generate_series(1, 200)`,
      );
      for (const g of gen.rows) {
        expect(g.n).toMatch(NUMBER);
        expect(g.c).toMatch(CODE);
      }

      // Forced collision: inside ONE superuser transaction (rolled back), the number generator
      // first returns an EXISTING number; the function must retry and still issue once.
      const { e } = await eligibleLearner();
      const taken = [...numbers][0];
      await q("BEGIN");
      try {
        await q("CREATE TEMP TABLE t116_calls (n int) ON COMMIT DROP");
        await q("INSERT INTO t116_calls VALUES (0)");
        await q("GRANT ALL ON t116_calls TO credentialtrack_rls");
        await q(
          `CREATE OR REPLACE FUNCTION app.new_certificate_number(p_issued_at timestamptz)
             RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
             AS $fn$
           DECLARE v int;
           BEGIN
             UPDATE pg_temp.t116_calls SET n = n + 1 RETURNING n INTO v;
             IF v = 1 THEN RETURN '${taken}'; END IF;
             RETURN 'CT-2099-ZZZZ-' || lpad(v::text, 4, '0');
           END $fn$`,
        );
        await q("SET LOCAL ROLE credentialtrack_app");
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          people.coord.id,
          A.id,
        ]);
        const { rows } = await q("SELECT * FROM app.issue_certificate($1, $2)", [A.id, e]);
        expect(rows).toHaveLength(1);
        expect(rows[0].certificate_number).toBe("CT-2099-ZZZZ-0002");
        await q("RESET ROLE");
        expect((await q("SELECT n FROM pg_temp.t116_calls")).rows[0].n).toBe(2);
        expect(
          (await q("SELECT count(*)::int AS n FROM certificates WHERE enrollment_id = $1", [e]))
            .rows[0].n,
        ).toBe(1);
      } finally {
        await q("ROLLBACK");
      }
      // The real generator is back (the replacement was rolled back).
      expect((await q("SELECT app.new_certificate_number(now()) AS n")).rows[0].n).toMatch(NUMBER);
      expect(await certificatesOf(e)).toEqual([]);
    });

    it("duplicate numbers or codes are refused by the database itself", async () => {
      const { e } = await eligibleLearner();
      await issue("coord", A.id, e);
      const [c] = await certificatesOf(e);
      const second = await eligibleLearner();
      const insert = (number: string, code: string) =>
        q(
          `INSERT INTO certificates (organization_id, enrollment_id, learner_user_id, program_id,
                                     certificate_number, verification_code, title, issued_at,
                                     requirements_snapshot)
           SELECT organization_id, id, user_id, $2, $3, $4, 'x', now(), '{}'
             FROM enrollments WHERE id = $1`,
          [second.e, second.p.id, number, code],
        );
      await expect(
        insert(c.certificate_number, "0000-0000-0000-0000-0000-0001"),
      ).rejects.toMatchObject({ code: "23505", constraint: "certificates_number_key" });
      await expect(insert("CT-2026-0000-0001", c.verification_code)).rejects.toMatchObject({
        code: "23505",
        constraint: "certificates_verification_code_key",
      });
    });
  });

  // ------------------------------------------------------------------------ expiry
  describe("expiry", () => {
    it("14. from the program's validity months (calendar months from the database clock)", async () => {
      const { e } = await eligibleLearner(12);
      await issue("coord", A.id, e);
      const { rows } = await q(
        `SELECT issued_at, expires_at, expires_at = app.certificate_expiry(issued_at, 12) AS ok,
                (issued_at AT TIME ZONE 'UTC') + interval '12 months'
                  = (expires_at AT TIME ZONE 'UTC') AS calendar,
                abs(extract(epoch FROM issued_at - created_at)) < 1 AS db_clock
           FROM certificates WHERE enrollment_id = $1`,
        [e],
      );
      expect(rows[0]).toMatchObject({ ok: true, calendar: true, db_clock: true });
      expect(
        (await q("SELECT app.certificate_state('valid', $1) AS s", [rows[0].expires_at])).rows[0].s,
      ).toBe("valid");
    });

    it("15. NULL validity: never expires", async () => {
      const { e } = await eligibleLearner(null);
      const [r] = await issue("coord", A.id, e);
      expect(r.expires_at).toBeNull();
      const [c] = await certificatesOf(e);
      expect(c.expires_at).toBeNull();
      expect(c.requirements_snapshot.validityMonths).toBeNull();
    });

    it("16. month-end and leap years are clamped to the month's last day (UTC)", async () => {
      const cases: [string, number, string][] = [
        ["2026-01-31T10:15:00Z", 1, "2026-02-28T10:15:00.000Z"],
        ["2028-01-31T10:15:00Z", 1, "2028-02-29T10:15:00.000Z"],
        ["2026-03-31T23:30:00Z", 1, "2026-04-30T23:30:00.000Z"],
        ["2028-02-29T00:00:00Z", 12, "2029-02-28T00:00:00.000Z"],
        ["2026-08-31T12:00:00Z", 6, "2027-02-28T12:00:00.000Z"],
        ["2026-05-15T08:00:00Z", 120, "2036-05-15T08:00:00.000Z"],
      ];
      for (const [issued, months, expected] of cases) {
        const { rows } = await q("SELECT app.certificate_expiry($1, $2) AS x", [issued, months]);
        expect(rows[0].x.toISOString(), `${issued} + ${months}`).toBe(expected);
      }
      // The session time zone does not change the result (computed in UTC).
      await q("BEGIN");
      await q("SET LOCAL TIME ZONE 'Pacific/Auckland'");
      const { rows } = await q("SELECT app.certificate_expiry('2026-01-31T10:15:00Z', 1) AS x");
      await q("COMMIT");
      expect(rows[0].x.toISOString()).toBe("2026-02-28T10:15:00.000Z");
      expect((await q("SELECT app.certificate_expiry(now(), NULL) AS x")).rows[0].x).toBeNull();
    });

    it("expired is derived, not stored; revoked always wins", async () => {
      const s = (status: string, expires: string | null) =>
        q("SELECT app.certificate_state($1, $2) AS s", [status, expires]).then((r) => r.rows[0].s);
      expect(await s("valid", null)).toBe("valid");
      expect(await s("valid", "2000-01-01T00:00:00Z")).toBe("expired");
      expect(await s("valid", "2999-01-01T00:00:00Z")).toBe("valid");
      expect(await s("revoked", "2000-01-01T00:00:00Z")).toBe("revoked");
      expect(await s("revoked", null)).toBe("revoked");
      const { rows } = await q("SELECT unnest(enum_range(NULL::certificate_status))::text AS v");
      expect(rows.map((r) => r.v)).toEqual(["valid", "revoked"]);
    });
  });

  // ---------------------------------------------------------------------- snapshot
  describe("requirements snapshot", () => {
    it("17. equals app.evaluate_eligibility in the issuing transaction, every kind", async () => {
      const p = await newProgram(24);
      const a = await newAssessment(p);
      const rH = await req.setMinimumHours(actor("coord"), p.id, 1);
      const rC = await req.setCategoryHours(actor("coord"), p.id, "practical", 1);
      await req.addAssessmentRequirement(actor("coord"), p.id, a.id);
      await req.addCourseRequirement(actor("coord"), p.id, p.course);
      await req.addModuleRequirement(actor("coord"), p.id, p.module);
      await req.setMinimumDuration(actor("coord"), p.id, 1);
      const [who, e] = await newLearner(p);
      await approved(who, e, 90, "practical");
      await record(e, a, 8);
      await comp.recordCompletion(actor("coord"), e, { kind: "course", courseId: p.course });
      await comp.recordCompletion(actor("coord"), e, { kind: "module", moduleId: p.module });
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q("UPDATE enrollments SET created_at = now() - interval '2 days' WHERE id = $1", [e]);
      await q("COMMIT");

      const { snapshot, evaluated } = await asApp(
        "coord",
        async (db) => {
          await db.query("SELECT * FROM app.issue_certificate($1, $2)", [A.id, e]);
          const ev = await db.query("SELECT * FROM app.evaluate_eligibility($1, $2)", [A.id, e]);
          const s = await db.query(
            "SELECT requirements_snapshot AS s FROM certificates WHERE enrollment_id = $1",
            [e],
          );
          return { snapshot: s.rows[0].s, evaluated: ev.rows };
        },
        true,
      );
      expect(snapshot).toMatchObject({
        version: 1,
        programId: p.id,
        enrollmentStatus: "active",
        eligible: true,
        reason: "eligible",
        certificateTitle: "Certificate of Clinical Competence",
        validityMonths: 24,
      });
      // Same transaction = same now(): identical to the engine's rows, in its order.
      expect(snapshot.requirements).toEqual(
        evaluated.map((r) => ({
          requirementId: r.requirement_id,
          kind: r.kind,
          met: r.met,
          current: Number(r.current_value),
          required: Number(r.required_value),
          hourCategory: r.hour_category,
          courseId: r.course_id,
          moduleId: r.module_id,
          assessmentId: r.assessment_id,
        })),
      );
      expect(snapshot.requirements).toHaveLength(6);
      expect(snapshot.requirements.every((i: { met: boolean }) => i.met)).toBe(true);
      expect(snapshot.requirements.map((i: { requirementId: string }) => i.requirementId)).toEqual(
        expect.arrayContaining([rH.id, rC.id]),
      );
      // No names, notes, reasons or user ids in the snapshot.
      expect(JSON.stringify(snapshot)).not.toMatch(/T116|Ward round|learnerUserId|note/i);
    });

    it("18. immutable: later requirement edits or removals do not change it; direct edits are refused", async () => {
      const { p, e } = await eligibleLearner();
      await issue("coord", A.id, e);
      const [before] = await certificatesOf(e);
      // Raise and then remove the requirement, add a new one: the certificate keeps its snapshot.
      const r = await req.setMinimumHours(actor("coord"), p.id, 50);
      await req.removeRequirement(actor("coord"), r.id);
      await req.addCourseRequirement(actor("coord"), p.id, p.course);
      const [after] = await certificatesOf(e);
      expect(after).toEqual(before);
      // Even a superuser cannot change an issued certificate (the guard refuses every column
      // except the valid -> revoked transition).
      for (const set of [
        `requirements_snapshot = '{"eligible":true}'`,
        `requirements_snapshot = jsonb_set(requirements_snapshot, '{reason}', '"x"')`,
        `certificate_number = 'CT-2026-0000-0000'`,
        `verification_code = '0000-0000-0000-0000-0000-0000'`,
        `expires_at = now() + interval '99 years'`,
        `issued_at = now() - interval '1 day'`,
        `title = 'Other'`,
        `enrollment_id = enrollment_id, learner_user_id = learner_user_id, issued_by_user_id = NULL`,
      ]) {
        await expect(
          q(`UPDATE certificates SET ${set} WHERE id = $1`, [before.id]),
          set,
        ).rejects.toMatchObject({
          code: "23514",
          message: "Issued certificates cannot be changed",
        });
      }
      expect((await certificatesOf(e))[0]).toEqual(before);
    });
  });

  // ------------------------------------------------------------------------- audit
  describe("audit", () => {
    it("19. certificate.issued in the same transaction, minimal details, never the code", async () => {
      const { p, e, who } = await eligibleLearner(6);
      const [issued] = await issue("coord", A.id, e);
      const id: string = issued.certificate_id;
      const { rows } = await q(
        "SELECT * FROM audit_events WHERE action = 'certificate.issued' AND target_id = $1",
        [id],
      );
      expect(rows).toHaveLength(1);
      const [c] = await certificatesOf(e);
      expect(rows[0]).toMatchObject({
        organization_id: A.id,
        actor_user_id: people.coord.id,
        target_type: "certificate",
      });
      expect(rows[0].details).toEqual({
        certificateId: id,
        certificateNumber: c.certificate_number,
        enrollmentId: e,
        programId: p.id,
        learnerUserId: people[who].id,
        expiresAt: expect.any(String),
        requirementCount: 1,
      });
      expect(JSON.stringify(rows[0].details)).not.toContain(c.verification_code);
      // Atomic: issue in a transaction that is then ROLLED BACK - neither the certificate nor
      // its audit row survives (they belong to the same transaction).
      const again = await eligibleLearner();
      const rolledBack = await asApp("admin", async (db) => {
        const [r] = (await db.query("SELECT * FROM app.issue_certificate($1, $2)", [A.id, again.e]))
          .rows;
        const seen = await db.query(
          "SELECT count(*)::int AS n FROM audit_events WHERE action = 'certificate.issued' AND target_id = $1",
          [r.certificate_id],
        );
        expect(seen.rows[0].n).toBe(1); // inside the issuing transaction: written together
        return r.certificate_id as string;
      }); // not committed
      expect(await certificatesOf(again.e)).toEqual([]);
      const gone = await q("SELECT count(*)::int AS n FROM audit_events WHERE target_id = $1", [
        rolledBack,
      ]);
      expect(gone.rows[0].n).toBe(0);
    });

    it("20. if the audit insert fails, nothing is issued", async () => {
      const { e } = await eligibleLearner();
      await q("BEGIN");
      try {
        await q(
          `CREATE FUNCTION pg_temp.t116_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $fn$
           BEGIN
             IF NEW.action = 'certificate.issued' THEN
               RAISE EXCEPTION 'audit unavailable' USING ERRCODE = 'XX000';
             END IF;
             RETURN NEW;
           END $fn$`,
        );
        await q(
          `CREATE TRIGGER t116_fail_audit BEFORE INSERT ON public.audit_events
             FOR EACH ROW EXECUTE FUNCTION pg_temp.t116_fail_audit()`,
        );
        await q("SET LOCAL ROLE credentialtrack_app");
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          people.coord.id,
          A.id,
        ]);
        await q("SAVEPOINT issue");
        await expect(
          q("SELECT * FROM app.issue_certificate($1, $2)", [A.id, e]),
        ).rejects.toMatchObject({ message: "audit unavailable" });
        await q("ROLLBACK TO SAVEPOINT issue");
        await q("RESET ROLE");
        expect(
          (await q("SELECT count(*)::int AS n FROM certificates WHERE enrollment_id = $1", [e]))
            .rows[0].n,
        ).toBe(0);
      } finally {
        await q("ROLLBACK");
      }
      expect(await certificatesOf(e)).toEqual([]);
      // Without the failing trigger it issues normally.
      expect(await issue("coord", A.id, e)).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------- who may issue
  describe("permissions and tenant isolation", () => {
    it("21. learners are refused (their own enrollment too)", async () => {
      const { e, who } = await eligibleLearner();
      expect(await refusal(who, e)).toMatchObject({
        code: "42501",
        message: "Only coordinators, admins and owners can issue certificates",
      });
      await expect(cert.issueCertificate(actor(who), e)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect(await certificatesOf(e)).toEqual([]);
    });

    it("22. unauthorised staff (assessors) are refused; owner, admin and coordinator may issue", async () => {
      const { e } = await eligibleLearner();
      expect(await refusal("assessor", e)).toMatchObject({ code: "42501" });
      await expect(cert.issueCertificate(actor("assessor"), e)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      // The service's own check is not the only one: a forged role still meets the database.
      await expect(
        cert.issueCertificate({ ...actor("assessor"), role: "coordinator" }, e),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await certificatesOf(e)).toEqual([]);
      for (const who of ["owner", "admin", "coord"]) {
        const x = await eligibleLearner();
        expect(await issue(who, A.id, x.e), who).toHaveLength(1);
      }
    });

    it("23. another organization: nothing is issued or revealed", async () => {
      const { e } = await eligibleLearner();
      // Org B's owner with org A's id (session is B), and with B's id for A's enrollment.
      expect(await issue("ownerB", A.id, e)).toEqual([]);
      expect(await issue("ownerB", B.id, e)).toEqual([]);
      await expect(cert.issueCertificate(actor("ownerB"), e)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      // No session context; unknown enrollment.
      expect(await issue(null, A.id, e)).toEqual([]);
      expect(await issue("coord", A.id, randomUUID())).toEqual([]);
      expect(await certificatesOf(e)).toEqual([]);
    });

    it("24. the app role cannot insert, update, delete or read the code directly", async () => {
      const { e } = await eligibleLearner();
      await issue("coord", A.id, e);
      const [c] = await certificatesOf(e);
      for (const [sql, params] of [
        ["UPDATE certificates SET status = 'revoked' WHERE id = $1", [c.id]],
        ["UPDATE certificates SET expires_at = NULL WHERE id = $1", [c.id]],
        ["DELETE FROM certificates WHERE id = $1", [c.id]],
        ["SELECT verification_code FROM certificates WHERE id = $1", [c.id]],
        ["SELECT revocation_reason FROM certificates WHERE id = $1", [c.id]],
        ["SELECT * FROM certificates WHERE id = $1", [c.id]],
        ["SELECT app.new_certificate_code()", []],
        ["SELECT app.new_certificate_number(now())", []],
      ] as const) {
        await expect(
          asApp("owner", (db) => db.query(sql, [...params])),
          sql,
        ).rejects.toMatchObject({ code: expect.stringMatching(/^42501$/) });
      }
      expect(await certificatesOf(e)).toEqual([c]);
    });

    it("reading: staff of the organization and the learner themselves only (RLS)", async () => {
      const { e, who } = await eligibleLearner();
      await issue("coord", A.id, e);
      const other = await eligibleLearner();
      const read = (reader: string, id = e) =>
        asApp(reader, (db) =>
          db
            .query("SELECT id, certificate_number FROM certificates WHERE enrollment_id = $1", [id])
            .then((r) => r.rows.length),
        );
      for (const staff of ["owner", "admin", "coord", "assessor"]) {
        expect(await read(staff), staff).toBe(1);
      }
      expect(await read(who)).toBe(1);
      expect(await read(other.who)).toBe(0);
      expect(await read("ownerB")).toBe(0);
      expect(await read(null as unknown as string)).toBe(0);
      // Services: the learner sees their own; another learner nothing; staff the list.
      expect(await cert.listMyCertificates(actor(who), e)).toEqual([
        expect.objectContaining({ state: "valid", requirementCount: 1 }),
      ]);
      expect(await cert.listMyCertificates(actor(other.who), e)).toEqual([]);
      expect(await cert.listEnrollmentCertificates(actor("assessor"), e)).toHaveLength(1);
      await expect(cert.listEnrollmentCertificates(actor(who), e)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect(await cert.listEnrollmentCertificates(actor("ownerB"), e)).toEqual([]);
    });
  });

  // -------------------------------------------------------------------- revocation
  describe("revocation (the only change the guard allows)", () => {
    // No revoke function yet (a later stage): simulate it as a privileged role.
    const revoke = async (id: string, reason: string | null, by = people.coord.id) => {
      await q("BEGIN");
      try {
        await q("SELECT set_config('app.user_id', $1, true)", [by]);
        await q(
          "UPDATE certificates SET status = 'revoked', revocation_reason = $2 WHERE id = $1",
          [id, reason],
        );
        await q("COMMIT");
      } catch (error) {
        await q("ROLLBACK");
        throw error;
      }
    };

    it("25. valid -> revoked once, with a reason; stamped by the database; then frozen", async () => {
      const { e } = await eligibleLearner();
      await issue("coord", A.id, e);
      const [c] = await certificatesOf(e);
      await expect(revoke(c.id, "   ")).rejects.toMatchObject({
        message: "A reason is required to revoke a certificate",
      });
      await revoke(c.id, "Issued to the wrong learner");
      const [r] = await certificatesOf(e);
      expect(r).toMatchObject({
        status: "revoked",
        revoked_by_user_id: people.coord.id,
        certificate_number: c.certificate_number,
        requirements_snapshot: c.requirements_snapshot,
      });
      expect(r.revoked_at).toBeInstanceOf(Date);
      expect(
        (
          await q(
            "SELECT app.certificate_state(status, expires_at) AS s FROM certificates WHERE id = $1",
            [c.id],
          )
        ).rows[0].s,
      ).toBe("revoked");
      // Never back to valid, never edited again.
      await expect(
        q("UPDATE certificates SET status = 'valid' WHERE id = $1", [c.id]),
      ).rejects.toMatchObject({
        message: "Revoked certificates cannot be changed",
      });
      await expect(
        q("UPDATE certificates SET revocation_reason = 'Other' WHERE id = $1", [c.id]),
      ).rejects.toMatchObject({ message: "Revoked certificates cannot be changed" });
    });

    it("26. after revocation a new certificate may be issued; never two valid ones", async () => {
      const { e } = await eligibleLearner();
      await issue("coord", A.id, e);
      const [first] = await certificatesOf(e);
      // While valid: no second one, not even by a superuser insert.
      await expect(
        q(
          `INSERT INTO certificates (organization_id, enrollment_id, learner_user_id, program_id,
                                     certificate_number, verification_code, title, issued_at,
                                     requirements_snapshot)
           SELECT organization_id, enrollment_id, learner_user_id, program_id,
                  'CT-2026-1111-1111', '1111-1111-1111-1111-1111-1111', title, now(), '{}'
             FROM certificates WHERE id = $1`,
          [first.id],
        ),
      ).rejects.toMatchObject({ code: "23505", constraint: "certificates_one_valid_key" });
      await revoke(first.id, "Reissued with the corrected title");
      const [again] = await issue("coord", A.id, e);
      expect(again.certificate_number).not.toBe(first.certificate_number);
      const all = await certificatesOf(e);
      expect(all.map((c) => c.status)).toEqual(["revoked", "valid"]);
      expect(await refusal("coord", e)).toMatchObject({ code: "23505" });
      // A new certificate is never "un-revoked" into a second valid one.
      await expect(
        q("UPDATE certificates SET status = 'valid' WHERE id = $1", [first.id]),
      ).rejects.toMatchObject({ message: "Revoked certificates cannot be changed" });
      const valid = await q(
        "SELECT count(*)::int AS n FROM certificates WHERE enrollment_id = $1 AND status = 'valid'",
        [e],
      );
      expect(valid.rows[0].n).toBe(1);
      // Staff list: newest first, both states.
      const list = await cert.listEnrollmentCertificates(actor("coord"), e);
      expect(list.map((c) => c.state)).toEqual(["valid", "revoked"]);
    });
  });

  // ------------------------------------------------------------------------ races
  describe("concurrency (separate connections, real locks)", () => {
    it("12. two staff issue at the same time: exactly one certificate, the other is a duplicate", async () => {
      const { e } = await eligibleLearner();
      const s1 = await session("coord");
      const s2 = await session("admin");
      try {
        const first = await startIssue(s1, A.id, e);
        expect(first.error).toBeNull();
        const second = startIssue(s2, A.id, e);
        await blockedOnLock(s2.pid); // waits for the enrollment / program lock
        await s1.commit();
        const result = await second;
        expect(result.error).toMatchObject({
          code: "23505",
          message: "This enrollment already has a valid certificate",
        });
      } finally {
        await s1.end();
        await s2.end();
      }
      expect(await certificatesOf(e)).toHaveLength(1);
      const audits = await q(
        "SELECT count(*)::int AS n FROM audit_events WHERE action = 'certificate.issued' AND details->>'enrollmentId' = $1",
        [e],
      );
      expect(audits.rows[0].n).toBe(1);
    }, 30_000);

    it("27. eligibility falls during issuance: the issuance waits and re-evaluates", async () => {
      // (a) An approval is being revoked (uncommitted) when issuance starts: issuance waits for
      //     the hour entry, then sees it revoked and refuses.
      const a = await eligibleLearner();
      const revoker = await session("coord");
      const issuer = await session("admin");
      try {
        await revoker.c.query("SELECT app.hours_revoke_approval($1, $2, 'Wrong date')", [
          A.id,
          a.entry,
        ]);
        const pending = startIssue(issuer, A.id, a.e);
        await blockedOnLock(issuer.pid);
        await revoker.commit();
        expect((await pending).error).toMatchObject({
          code: "23514",
          message: "Not all requirements are met",
        });
      } finally {
        await revoker.end();
        await issuer.end();
      }
      expect(await certificatesOf(a.e)).toEqual([]);

      // (b) Issuance holds its locks first: revoking the approval waits until the certificate is
      //     committed (it was valid when issued), then succeeds.
      const b = await eligibleLearner();
      const issuer2 = await session("coord");
      const revoker2 = await session("admin");
      try {
        expect((await startIssue(issuer2, A.id, b.e)).error).toBeNull();
        const revoking = revoker2.c.query("SELECT app.hours_revoke_approval($1, $2, 'Late')", [
          A.id,
          b.entry,
        ]);
        await blockedOnLock(revoker2.pid);
        await issuer2.commit();
        await revoking;
        await revoker2.commit();
      } finally {
        await issuer2.end();
        await revoker2.end();
      }
      expect(await certificatesOf(b.e)).toHaveLength(1);

      // (c) Withdrawal in progress: issuance waits, then refuses as withdrawn.
      const c = await eligibleLearner();
      const withdrawer = await session("coord");
      const issuer3 = await session("admin");
      try {
        await withdrawer.c.query(
          // As the service does: status only (the guard sets the reason and dates).
          "UPDATE enrollments SET status = 'withdrawn' WHERE id = $1",
          [c.e],
        );
        const pending = startIssue(issuer3, A.id, c.e);
        await blockedOnLock(issuer3.pid);
        await withdrawer.commit();
        expect((await pending).error).toMatchObject({
          code: "23514",
          message: "Withdrawn enrollments cannot receive a certificate",
        });
      } finally {
        await withdrawer.end();
        await issuer3.end();
      }

      // (d) A passing attempt is being voided: issuance waits, then refuses.
      const p = await newProgram();
      const asmt = await newAssessment(p);
      await req.addAssessmentRequirement(actor("coord"), p.id, asmt.id);
      const [, e] = await newLearner(p);
      const pass = await record(e, asmt, 9);
      const voider = await session("coord");
      const issuer4 = await session("admin");
      try {
        await voider.c.query("SELECT app.void_assessment_attempt($1, $2, 'Wrong learner')", [
          A.id,
          pass.id,
        ]);
        const pending = startIssue(issuer4, A.id, e);
        await blockedOnLock(issuer4.pid);
        await voider.commit();
        expect((await pending).error).toMatchObject({ code: "23514" });
      } finally {
        await voider.end();
        await issuer4.end();
      }
      expect(await certificatesOf(e)).toEqual([]);
    }, 60_000);

    it("requirements or certificate settings change during issuance", async () => {
      // (a) A requirement is raised (uncommitted): issuance waits for the requirement row,
      //     then evaluates the NEW minimum and refuses.
      const a = await eligibleLearner();
      const [r] = (
        await q(
          "SELECT id FROM credential_requirements WHERE program_id = $1 AND status = 'active'",
          [a.p.id],
        )
      ).rows;
      const editor = await session("coord");
      const issuer = await session("admin");
      try {
        await editor.c.query("UPDATE credential_requirements SET min_minutes = 600 WHERE id = $1", [
          r.id,
        ]);
        const pending = startIssue(issuer, A.id, a.e);
        await blockedOnLock(issuer.pid);
        await editor.commit();
        expect((await pending).error).toMatchObject({
          code: "23514",
          message: "Not all requirements are met",
        });
      } finally {
        await editor.end();
        await issuer.end();
      }

      // (b) A NEW requirement is being added (uncommitted): its guard holds the program, so
      //     issuance waits, then sees the new (unmet) requirement and refuses.
      const b = await eligibleLearner();
      const adder = await session("coord");
      const issuer2 = await session("admin");
      try {
        await adder.c.query(
          `INSERT INTO credential_requirements (organization_id, program_id, kind, course_id,
                                               created_by_user_id)
           VALUES ($1, $2, 'course', $3, $4)`,
          [A.id, b.p.id, b.p.course, people.coord.id],
        );
        const pending = startIssue(issuer2, A.id, b.e);
        await blockedOnLock(issuer2.pid);
        await adder.commit();
        expect((await pending).error).toMatchObject({ code: "23514" });
      } finally {
        await adder.end();
        await issuer2.end();
      }

      // (c) Validity months change (uncommitted): issuance waits for the program and uses the
      //     committed NEW value.
      const c = await eligibleLearner(12);
      const settings = await session("coord");
      const issuer3 = await session("admin");
      try {
        await settings.c.query(
          "UPDATE programs SET certificate_validity_months = 6, certificate_title = 'Renamed' WHERE id = $1",
          [c.p.id],
        );
        const pending = startIssue(issuer3, A.id, c.e);
        await blockedOnLock(issuer3.pid);
        await settings.commit();
        const done = await pending;
        expect(done.error).toBeNull();
        expect(done.rows[0].certificate_title).toBe("Renamed");
        await issuer3.commit();
      } finally {
        await settings.end();
        await issuer3.end();
      }
      const [issued] = await certificatesOf(c.e);
      expect(issued.requirements_snapshot.validityMonths).toBe(6);
      expect(
        (
          await q("SELECT app.certificate_expiry($1, 6) = $2 AS ok", [
            issued.issued_at,
            issued.expires_at,
          ])
        ).rows[0].ok,
      ).toBe(true);

      // (d) Issuance first: a settings change waits until the certificate is committed; the
      //     certificate keeps the values it was issued with.
      const d = await eligibleLearner(12);
      const issuer4 = await session("coord");
      const settings2 = await session("admin");
      try {
        expect((await startIssue(issuer4, A.id, d.e)).error).toBeNull();
        const changing = settings2.c.query(
          "UPDATE programs SET certificate_validity_months = 1 WHERE id = $1",
          [d.p.id],
        );
        await blockedOnLock(settings2.pid);
        await issuer4.commit();
        await changing;
        await settings2.commit();
      } finally {
        await issuer4.end();
        await settings2.end();
      }
      const [kept] = await certificatesOf(d.e);
      expect(kept.requirements_snapshot.validityMonths).toBe(12);
    }, 60_000);
  });
});
