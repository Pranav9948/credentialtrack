import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertLegacyHours } from "./legacy-hours";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 11.5: eligibility engine (drizzle/0029_eligibility_engine.sql).
 *
 * Every case builds REAL rows, then compares PostgreSQL's decision (app.evaluate_eligibility)
 * with the application's explanation (calculateProgress on the same snapshot) through the real
 * loaders, which run both in ONE transaction and report any disagreement. Expected outcomes are
 * also asserted explicitly, so agreement on a wrong answer would still fail.
 */
describe.skipIf(!hasTestDatabase)("eligibility engine (real database)", () => {
  type Evaluation = import("@/server/training/eligibility").EligibilityEvaluation;
  let req: typeof import("@/server/training/requirements");
  let asr: typeof import("@/server/training/assessment-requests");
  let prog: typeof import("@/server/training/progress");
  let comp: typeof import("@/server/training/completions");
  let enr: typeof import("@/server/training/enrollments");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  interface Person {
    id: string;
    org: { id: string; slug: string };
    role: "owner" | "admin" | "coordinator" | "assessor" | "learner";
  }
  const A = { id: randomUUID(), slug: `t115-${run}-a` };
  const B = { id: randomUUID(), slug: `t115-${run}-b` };
  const people: Record<string, Person> = {};
  const [P, P0, PB] = [randomUUID(), randomUUID(), randomUUID()];
  const [K, K0, KB] = [randomUUID(), randomUUID(), randomUUID()];
  const [C1, C2, M1, M2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);

  const actor = (who: string) => ({
    user: { id: people[who].id },
    org: { id: people[who].org.id },
    role: people[who].role,
  });
  const access = (who: string) =>
    ({
      ...actor(who),
      org: { ...people[who].org, name: "x", status: "active" },
    }) as unknown as import("@/server/authz/org-access").OrgAccess;

  async function addPerson(who: string, role: Person["role"], org = A) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t115-${run}-${who}`,
      `t115-${run}-${who}@example.com`,
      `T115 ${who}`,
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
  /** A new learner enrolled in a cohort; returns the enrollment id. */
  async function newLearner(who: string, cohort = K, org = A): Promise<string> {
    await addPerson(who, "learner", org);
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      org === A ? people.owner.id : people.ownerB.id,
      org.id,
    ]);
    const { rows } = await q(
      "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
      [org.id, cohort, people[who].id],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
    return rows[0].id;
  }
  async function asApp<T>(who: string | null, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (who) {
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [people[who].id, people[who].org.id],
        );
      }
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  const raw = (who: string | null, orgId: string, enrollmentId: string) =>
    asApp(who, (db) =>
      db
        .query("SELECT * FROM app.evaluate_eligibility($1, $2)", [orgId, enrollmentId])
        .then((r) => r.rows),
    );

  /**
   * THE consistency check: staff loader (database decision + explanation, one transaction) must
   * agree; the learner's own loader must give the same decision. Returns the evaluation.
   */
  async function evaluate(enrollmentId: string, learner?: string): Promise<Evaluation> {
    const staff = await prog.getEnrollmentProgress(access("coord"), enrollmentId);
    expect(staff.eligibility, "staff eligibility").not.toBeNull();
    expect(staff.eligibility!.problems).toEqual([]);
    expect(staff.eligibility!.consistent).toBe(true);
    if (learner) {
      const mine = (await prog.getMyProgress(access(learner))).enrollments.find(
        (e) => e.enrollmentId === enrollmentId,
      );
      expect(mine?.eligibility?.problems).toEqual([]);
      // A separate load (its own database clock): identical except the live elapsed time.
      const stable = (ev: Evaluation | undefined) =>
        ev && {
          ...ev,
          items: ev.items.map((i) =>
            i.kind === "minimum_programme_duration" ? { ...i, current: "(elapsed)" } : i,
          ),
        };
      expect(stable(mine?.eligibility?.evaluation)).toEqual(stable(staff.eligibility!.evaluation));
    }
    return staff.eligibility!.evaluation;
  }
  const itemOf = (ev: Evaluation, requirementId: string) =>
    ev.items.find((i) => i.requirementId === requirementId)!;
  const clear = async (program = P) => {
    for (const r of await req.listRequirements(actor("coord"), program)) {
      await req.removeRequirement(actor("coord"), r.id);
    }
  };
  let today: string;
  /** Stage 12.12: learners no longer log hours - an approved entry from before (history). */
  const oldApprovedHours = (who: string, enrollmentId: string, minutes: number) =>
    insertLegacyHours(q, {
      orgId: A.id,
      enrollmentId,
      learnerId: people[who].id,
      minutes,
      activityDate: today,
      category: "practical",
      status: "approved",
    });
  /** The trainer's assessment through the real workflow: ask, questions, answers, marks (of 10). */
  async function assess(enrollmentId: string, who: string, marks: number) {
    const { id } = await asr.requestAssessment(actor(who), enrollmentId);
    await asr.sendQuestions(actor("coord"), id, {
      questions: [{ question: "Explain the procedure.", marks: 10 }],
      passMarks: 7,
    });
    const question = (
      await q("SELECT id FROM assessment_request_questions WHERE request_id = $1", [id])
    ).rows[0].id as string;
    await asr.submitAnswers(actor(who), id, [{ id: question, answer: "Secret learner answer" }]);
    return asr.markAnswers(actor("coord"), id, {
      marks: [{ id: question, marks }],
      feedback: "Secret trainer feedback",
    });
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    req = await import("@/server/training/requirements");
    asr = await import("@/server/training/assessment-requests");
    prog = await import("@/server/training/progress");
    comp = await import("@/server/training/completions");
    enr = await import("@/server/training/enrollments");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 3 });

    // Organizations need their creator first.
    const ownerId = randomUUID();
    const ownerBId = randomUUID();
    for (const [id, who] of [
      [ownerId, "owner"],
      [ownerBId, "ownerB"],
    ]) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        id,
        `t115-${run}-${who}`,
        `t115-${run}-${who}@example.com`,
        `T115 ${who}`,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES
         ($1,$2,'T115 A',$5), ($3,$4,'T115 B',$6)`,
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
    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$4,'Eligibility program','active'), ($2,$4,'Empty program','active'),
         ($3,$5,'Org B program','active')`,
      [P, P0, PB, A.id, B.id],
    );
    // Practical courses: these tests record completions by hand (drizzle/0043: only practical
    // courses may be completed by hand; normal ones complete from their materials).
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position, status, is_practical)
       VALUES ($1,$3,$4,'Clinical foundations',0,'active',true),
              ($2,$3,$4,'Pharmacology',1,'active',true)`,
      [C1, C2, A.id, P],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position, status) VALUES
         ($1,$3,$4,'Infection control',0,'active'), ($2,$3,$4,'Hand hygiene',1,'active')`,
      [M1, M2, A.id, C1],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$4,$5,'K', current_date - 30, current_date + 30, 'active'),
         ($2,$4,$6,'K0', current_date - 30, current_date + 30, 'active'),
         ($3,$7,$8,'KB', current_date - 30, current_date + 30, 'active')`,
      [K, K0, KB, A.id, P, P0, B.id, PB],
    );
    today = (await q("SELECT current_date::text AS d")).rows[0].d;
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t115-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ---------------------------------------------------------------- function security
  describe("function security", () => {
    it("helper-role owner, SECURITY DEFINER, fixed search_path, app EXECUTE only (no PUBLIC)", async () => {
      const { rows } = await q(
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.provolatile, p.proconfig,
                p.proacl::text AS acl,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app,
                pg_get_function_identity_arguments(p.oid) AS args
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname = 'evaluate_eligibility'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        owner: "credentialtrack_rls",
        prosecdef: true,
        provolatile: "s",
        proconfig: ["search_path=pg_catalog"],
        app: true,
        args: "p_org_id uuid, p_enrollment_id uuid",
      });
      expect(rows[0].acl).not.toMatch(/(^|[{,])=X/);
      // Only the app role (and the owner) may execute it.
      const grantees = await q(
        `SELECT DISTINCT grantee FROM information_schema.routine_privileges
          WHERE routine_schema = 'app' AND routine_name = 'evaluate_eligibility' ORDER BY 1`,
      );
      expect(grantees.rows.map((r) => r.grantee)).toEqual([
        "credentialtrack_app",
        "credentialtrack_rls",
      ]);
    });
  });

  // ------------------------------------------------------------------ who may call
  describe("access (direct calls as the application role)", () => {
    it("staff of the organization and the learner themselves; nobody else gets a row", async () => {
      const e1 = await newLearner("acc1");
      const e2 = await newLearner("acc2");
      const eB = await newLearner("accB", KB, B);
      for (const who of ["owner", "admin", "coord", "assessor", "acc1"]) {
        const rows = await raw(who, A.id, e1);
        expect(rows.length, who).toBeGreaterThan(0);
        expect(rows[0].enrollment_id, who).toBe(e1);
      }
      // Another learner's enrollment; another organization; mismatched organization id;
      // unknown enrollment; no session context.
      expect(await raw("acc2", A.id, e1)).toEqual([]);
      expect(await raw("acc1", A.id, e2)).toEqual([]);
      expect(await raw("ownerB", B.id, e1)).toEqual([]);
      expect(await raw("ownerB", A.id, e1)).toEqual([]);
      expect(await raw("coord", B.id, eB)).toEqual([]);
      expect(await raw("coord", A.id, eB)).toEqual([]);
      expect(await raw("coord", A.id, randomUUID())).toEqual([]);
      expect(await raw(null, A.id, e1)).toEqual([]);
      expect((await raw("ownerB", B.id, eB)).length).toBeGreaterThan(0);
      // Loaders: other organization 404; the learner sees only their own enrollments.
      await expect(prog.getEnrollmentProgress(access("ownerB"), e1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      const mine = await prog.getMyProgress(access("acc1"));
      expect(mine.enrollments.map((e) => e.enrollmentId)).toEqual([e1]);
    });

    it("a learner whose membership has ended (or an earlier membership's enrollment) gets nothing", async () => {
      const e = await newLearner("acc3");
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q("UPDATE memberships SET created_at = now() WHERE user_id = $1", [people.acc3.id]);
      await q("COMMIT");
      expect(await raw("acc3", A.id, e)).toEqual([]);
      const mine = (await prog.getMyProgress(access("acc3"))).enrollments[0];
      expect(mine).toMatchObject({ available: false, eligibility: null });
    });

    it("returns ids, kinds and numbers only - no names, notes, reasons or user ids", async () => {
      await clear();
      const e = await newLearner("priv");
      await req.addTrainerAssessmentRequirement(actor("coord"), P);
      expect(await assess(e, "priv", 9)).toMatchObject({ passed: true });
      const rows = await raw("priv", A.id, e);
      expect(Object.keys(rows[0]).sort()).toEqual(
        [
          "assessment_id",
          "course_id",
          "current_value",
          "eligible",
          "enrollment_id",
          "enrollment_status",
          "hour_category",
          "kind",
          "met",
          "module_id",
          "reason",
          "required_value",
          "requirement_id",
        ].sort(),
      );
      const text = JSON.stringify(rows);
      expect(text).not.toMatch(/Secret|Explain the procedure/);
      expect(text).not.toContain(people.priv.id);
      await clear();
    });
  });

  // ------------------------------------------------------------ requirement types
  describe("training hours (retired in Stage 12.12)", () => {
    it("hours requirements cannot be set; archived ones and old approved hours are ignored", async () => {
      await clear();
      const e = await newLearner("mh");
      expect(req).not.toHaveProperty("setMinimumHours");
      expect(req).not.toHaveProperty("setCategoryHours");
      // An hours requirement archived by migration 0042 (history only).
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q(
        "INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes, status) VALUES ($1,$2,'min_hours',60,'archived')",
        [A.id, P],
      );
      await q("COMMIT");
      await oldApprovedHours("mh", e, 600);
      const rc = await req.addCourseRequirement(actor("coord"), P, C1);
      const ev = await evaluate(e, "mh");
      expect(ev.items.map((i) => i.requirementId)).toEqual([rc.id]);
      expect(ev).toMatchObject({ eligible: false, reason: "requirements_not_met" });
      await comp.recordCompletion(actor("coord"), e, { kind: "course", courseId: C1 });
      expect(await evaluate(e, "mh")).toMatchObject({ eligible: true, reason: "eligible" });
      await clear();
    });
  });

  describe("the trainer's assessment (pass_assessment without an assessment)", () => {
    it("none, failed, passed; other learners and enrollments never count", async () => {
      await clear();
      const e = await newLearner("pa");
      const other = await newLearner("pa2");
      const r = await req.addTrainerAssessmentRequirement(actor("coord"), P);
      const ev = async (enrollmentId = e, who = "pa") =>
        itemOf(await evaluate(enrollmentId, who), r.id);

      expect(await ev()).toMatchObject({ met: false, current: 0, required: 1, assessmentId: null });
      expect(await assess(e, "pa", 6)).toMatchObject({ passed: false });
      expect((await ev()).met).toBe(false);
      await assess(other, "pa2", 10); // another learner passes
      expect((await ev()).met).toBe(false);
      expect((await ev(other, "pa2")).met).toBe(true);
      expect(await assess(e, "pa", 7)).toMatchObject({ passed: true }); // exactly the pass marks
      expect(await ev()).toMatchObject({ met: true, current: 1 });
      // The same learner's enrollment in another cohort of the same program: not met there.
      const k2 = randomUUID();
      await q(
        "INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES ($1,$2,$3,'K second', current_date - 30, current_date + 30, 'active')",
        [k2, A.id, P],
      );
      await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
        people.owner.id,
        A.id,
      ]);
      const second = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, k2, people.pa.id],
        )
      ).rows[0].id;
      await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
      expect((await ev(second, "pa")).met).toBe(false);
      await clear();
    });
  });

  describe("course and module completion (course, module)", () => {
    it("exact course/module only; revoked completions stop counting", async () => {
      await clear();
      const e = await newLearner("cm");
      const other = await newLearner("cm2");
      const rc = await req.addCourseRequirement(actor("coord"), P, C1);
      const rm = await req.addModuleRequirement(actor("coord"), P, M1);
      const ev = async () => evaluate(e, "cm");

      await comp.recordCompletion(actor("coord"), e, { kind: "course", courseId: C2 }); // other course
      await comp.recordCompletion(actor("coord"), e, { kind: "module", moduleId: M2 }); // other module
      await comp.recordCompletion(actor("coord"), other, { kind: "course", courseId: C1 }); // other learner
      await comp.recordCompletion(actor("coord"), other, { kind: "module", moduleId: M1 });
      let now = await ev();
      expect(itemOf(now, rc.id)).toMatchObject({ met: false, current: 0, courseId: C1 });
      expect(itemOf(now, rm.id)).toMatchObject({ met: false, current: 0, moduleId: M1 });

      const c = await comp.recordCompletion(actor("coord"), e, { kind: "course", courseId: C1 });
      const m = await comp.recordCompletion(actor("coord"), e, { kind: "module", moduleId: M1 });
      now = await ev();
      expect([itemOf(now, rc.id).met, itemOf(now, rm.id).met, now.eligible]).toEqual([
        true,
        true,
        true,
      ]);
      await comp.revokeCompletion(actor("coord"), c.id);
      now = await ev();
      expect([itemOf(now, rc.id).met, itemOf(now, rm.id).met, now.eligible]).toEqual([
        false,
        true,
        false,
      ]);
      await comp.recordCompletion(actor("coord"), e, { kind: "course", courseId: C1 });
      await comp.revokeCompletion(actor("coord"), m.id);
      now = await ev();
      expect([itemOf(now, rc.id).met, itemOf(now, rm.id).met, now.eligible]).toEqual([
        true,
        false,
        false,
      ]);
      await clear();
    });
  });

  // ------------------------------------------------------------- enrollment status
  describe("enrollment status", () => {
    it("withdrawn after every requirement is met: never eligible; completed: still eligible", async () => {
      await clear();
      const r = await req.addCourseRequirement(actor("coord"), P, C1);
      const w = await newLearner("wd");
      await comp.recordCompletion(actor("coord"), w, { kind: "course", courseId: C1 });
      expect(await evaluate(w, "wd")).toMatchObject({ eligible: true, reason: "eligible" });
      await enr.withdrawEnrollment(actor("coord"), w, {});
      const after = await evaluate(w, "wd");
      expect(after).toMatchObject({ status: "withdrawn", eligible: false, reason: "withdrawn" });
      expect(itemOf(after, r.id).met).toBe(true); // the requirement itself is still met

      const c = await newLearner("cp");
      await comp.recordCompletion(actor("coord"), c, { kind: "course", courseId: C1 });
      await enr.completeEnrollment(actor("coord"), c);
      expect(await evaluate(c, "cp")).toMatchObject({
        status: "completed",
        eligible: true,
        reason: "eligible",
      });
      await clear();
    });

    it("no active requirements: one row without a requirement, not eligible", async () => {
      const e = await newLearner("none", K0);
      const rows = await raw("coord", A.id, e);
      // Exactly one SENTINEL row: the enrollment-level result is set by PostgreSQL, every
      // requirement column is NULL.
      expect(rows).toEqual([
        {
          enrollment_id: e,
          enrollment_status: "active",
          eligible: false,
          reason: "no_requirements",
          requirement_id: null,
          kind: null,
          met: null,
          current_value: null,
          required_value: null,
          hour_category: null,
          course_id: null,
          module_id: null,
          assessment_id: null,
        },
      ]);
      expect(await evaluate(e, "none")).toMatchObject({
        eligible: false,
        reason: "no_requirements",
        items: [],
      });
      // Removed requirements do not count either.
      const r = await req.addTrainerAssessmentRequirement(actor("coord"), P0);
      expect((await evaluate(e, "none")).items).toHaveLength(1);
      await req.removeRequirement(actor("coord"), r.id);
      expect(await evaluate(e, "none")).toMatchObject({ reason: "no_requirements" });
      // Withdrawn AND no requirements: still one sentinel row; "withdrawn" takes precedence.
      const w = await newLearner("nonewd", K0);
      await enr.withdrawEnrollment(actor("coord"), w, {});
      expect(await raw("coord", A.id, w)).toMatchObject([
        {
          enrollment_status: "withdrawn",
          eligible: false,
          reason: "withdrawn",
          requirement_id: null,
        },
      ]);
      expect(await evaluate(w, "nonewd")).toMatchObject({
        status: "withdrawn",
        eligible: false,
        reason: "withdrawn",
        items: [],
      });
    });
  });

  // ------------------------------------------------------------- combined
  describe("all three requirement types together", () => {
    it("eligible only when every one is met; one revoked completion makes it not eligible", async () => {
      await clear();
      const e = await newLearner("all");
      await req.addTrainerAssessmentRequirement(actor("coord"), P);
      await req.addCourseRequirement(actor("coord"), P, C1);
      await req.addModuleRequirement(actor("coord"), P, M1);

      let ev = await evaluate(e, "all");
      expect(ev.items.map((i) => i.kind)).toEqual(["course", "module", "pass_assessment"]);
      expect(ev.items.map((i) => i.met)).toEqual([false, false, false]);
      expect(ev).toMatchObject({ eligible: false, reason: "requirements_not_met" });

      // The courses first: the learner can only ask for the assessment after them.
      const course = await comp.recordCompletion(actor("coord"), e, {
        kind: "course",
        courseId: C1,
      });
      await comp.recordCompletion(actor("coord"), e, { kind: "module", moduleId: M1 });
      await assess(e, "all", 9);
      ev = await evaluate(e, "all");
      expect(ev.items.every((i) => i.met)).toBe(true);
      expect(ev).toMatchObject({ eligible: true, reason: "eligible" });

      await comp.revokeCompletion(actor("coord"), course.id);
      ev = await evaluate(e, "all");
      expect(ev.items.filter((i) => !i.met).map((i) => i.kind)).toEqual(["course"]);
      expect(ev).toMatchObject({ eligible: false, reason: "requirements_not_met" });
      await clear();
    });
  });
});
