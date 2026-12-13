import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Requirement kinds after Stage 13 (drizzle/0045, 0046): a program requires its courses / modules
 * and the trainer's assessment (a pass_assessment requirement without an assessment). The old
 * assessment and minimum-duration requirements can no longer be active. Also the program
 * certificate settings (drizzle/0028). Database enforcement, services, progress (staff, learner,
 * live snapshot), Server Actions and API. Real test database.
 */
let currentSession: Session | null = null;
vi.mock("@/server/authz/org-access", async (orig) => {
  const actual = await orig<typeof import("@/server/authz/org-access")>();
  return {
    ...actual,
    checkOrgPermission: vi.fn(
      (slug: string, permission: Parameters<typeof actual.evaluateOrgAccess>[2]) =>
        actual.evaluateOrgAccess(currentSession, slug, permission),
    ),
  };
});
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));

describe.skipIf(!hasTestDatabase)("requirement kinds (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let req: typeof import("@/server/training/requirements");
  let asr: typeof import("@/server/training/assessment-requests");
  let prog: typeof import("@/server/training/progress");
  let programsSvc: typeof import("@/server/training/programs");
  let snapshot: typeof import("@/server/realtime/snapshot");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let routes: Record<string, Record<string, Handler>>;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t114-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T114 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    l1: mk("l1"), // K (program P) and K3 (program P, second enrollment)
    l2: mk("l2"), // K
    l3: mk("l3"), // K2 (program P2)
    ownerB: mk("ownerb"),
    lB: mk("lb"), // KB (organization B)
  };
  type Who = keyof typeof U;
  const ROLE: Record<Who, "owner" | "admin" | "coordinator" | "assessor" | "learner"> = {
    owner: "owner",
    admin: "admin",
    coord: "coordinator",
    assessor: "assessor",
    l1: "learner",
    l2: "learner",
    l3: "learner",
    ownerB: "owner",
    lB: "learner",
  };
  const A = { id: randomUUID(), slug: `t114-${run}-a` };
  const B = { id: randomUUID(), slug: `t114-${run}-b` };
  const inB = (u: Who) => u === "ownerB" || u === "lB";
  const orgOf = (u: Who) => (inB(u) ? B : A);
  // P: main program; P2: second program; PX: program for isolated combination tests; PB: org B.
  const [P, P2, PX, PB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [K, K2, K3, KX, KB] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const C1 = randomUUID(); // course of PX
  const ENR: Record<string, string> = {};
  const idle = { status: "idle" as const };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: orgOf(u).id }, role: ROLE[u] });
  /** OrgAccess-like actor for the progress loaders. */
  const access = (u: Who) =>
    ({
      ...actor(u),
      org: { id: orgOf(u).id, slug: orgOf(u).slug, name: "x", status: "active" },
    }) as unknown as import("@/server/authz/org-access").OrgAccess;
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };

  async function asApp<T>(u: Who | null, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (u) await setCtx(db, u);
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  const setCtx = (db: pg.PoolClient, u: Who) =>
    db.query("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
      U[u].id,
      orgOf(u).id,
    ]);
  /** The trainer's assessment through the real workflow: ask, questions, answers, marks (of 10). */
  async function assess(enrollment: string, learner: Who, marks: number) {
    const { id } = await asr.requestAssessment(actor(learner), ENR[enrollment]);
    await asr.sendQuestions(actor("coord"), id, {
      questions: [{ question: "Explain the procedure.", marks: 10 }],
      passMarks: 7,
    });
    const question = (
      await q("SELECT id FROM assessment_request_questions WHERE request_id = $1", [id])
    ).rows[0].id as string;
    await asr.submitAnswers(actor(learner), id, [{ id: question, answer: "My answer" }]);
    return asr.markAnswers(actor("coord"), id, {
      marks: [{ id: question, marks }],
      feedback: "",
    });
  }
  /** Removes every active requirement of a program (as the coordinator, through the service). */
  const clearRequirements = async (program: string) => {
    for (const r of await req.listRequirements(actor("coord"), program)) {
      await req.removeRequirement(actor("coord"), r.id);
    }
  };
  const itemOf = async (enrollment: string, requirementId: string) => {
    const p = await prog.getEnrollmentProgress(access("coord"), ENR[enrollment]);
    return p.enrollment.progress.items.find((i) => i.requirementId === requirementId);
  };
  const audits = (targetId: string) =>
    q(
      "SELECT action, actor_user_id, details FROM audit_events WHERE target_id = $1 ORDER BY created_at, id",
      [targetId],
    ).then((r) => r.rows);
  async function api(
    route: string,
    method: string,
    u: Who,
    params: Record<string, string>,
    body?: unknown,
  ) {
    const c = await helpers.sessionCookie(
      helpers.makeSession({
        user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
      }),
    );
    const headers = new Headers({ cookie: `ct_session=${c.ct_session}` });
    if (body !== undefined) headers.set("content-type", "application/json");
    const request = new NextRequest("http://localhost:3000/api/v1/x", {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await routes[route][method](request, {
      params: Promise.resolve({ slug: orgOf(u).slug, ...params }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    req = await import("@/server/training/requirements");
    asr = await import("@/server/training/assessment-requests");
    prog = await import("@/server/training/progress");
    programsSvc = await import("@/server/training/programs");
    snapshot = await import("@/server/realtime/snapshot");
    actions = await import("@/app/org/[slug]/_training/actions");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    routes = {
      program: await import("@/app/api/v1/orgs/[slug]/programs/[programId]/route"),
    } as unknown as Record<string, Record<string, Handler>>;
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 3 });

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES
         ($1,$2,'T114 A',$5), ($3,$4,'T114 B',$6)`,
      [A.id, A.slug, B.id, B.slug, U.owner.id, U.ownerB.id],
    );
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        orgOf(u).id,
        U[u].id,
        ROLE[u],
      ]);
    }
    // Memberships one year old, so backdated enrollments still belong to the current membership
    // (learners only see enrollments created during their current membership).
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(
      "UPDATE memberships SET created_at = now() - interval '1 year' WHERE organization_id = ANY($1)",
      [[A.id, B.id]],
    );
    await q("COMMIT");
    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$5,'Clinical Basics','active'), ($2,$5,'Second program','active'),
         ($3,$5,'Combined program','active'), ($4,$6,'Org B program','active')`,
      [P, P2, PX, PB, A.id, B.id],
    );
    await q(
      "INSERT INTO courses (id, organization_id, program_id, name, position, status, is_practical) VALUES ($1,$2,$3,'Infection control',0,'active',true)",
      [C1, A.id, PX],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$6,$7,'K', current_date - 30, current_date + 30, 'active'),
         ($2,$6,$8,'K2', current_date - 30, current_date + 30, 'active'),
         ($3,$6,$7,'K3', current_date - 30, current_date + 30, 'active'),
         ($4,$6,$9,'KX', current_date - 30, current_date + 30, 'active'),
         ($5,$10,$11,'KB', current_date - 30, current_date + 30, 'active')`,
      [K, K2, K3, KX, KB, A.id, P, P2, PX, B.id, PB],
    );
    const enroll = async (key: string, u: Who, cohort: string) => {
      await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
        inB(u) ? U.ownerB.id : U.owner.id,
        orgOf(u).id,
      ]);
      ENR[key] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [orgOf(u).id, cohort, U[u].id],
        )
      ).rows[0].id;
    };
    await enroll("l1", "l1", K);
    await enroll("l1k3", "l1", K3);
    await enroll("l2", "l2", K);
    await enroll("l3", "l3", K2);
    await enroll("l1x", "l1", KX);
    await enroll("lB", "lB", KB);
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t114-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------ database structure
  describe("database: kinds, columns and the simple-requirements rule", () => {
    it("requirement_kind keeps every old value (history); the app role's UPDATE columns are unchanged", async () => {
      const { rows } = await q("SELECT unnest(enum_range(NULL::requirement_kind))::text AS v");
      expect(rows.map((r) => r.v)).toEqual([
        "min_hours",
        "course",
        "module",
        "pass_assessment",
        "minimum_programme_duration",
        "category_hours",
      ]);
      const cols = async (table: string) =>
        (
          await q(
            `SELECT column_name FROM information_schema.column_privileges
              WHERE grantee = 'credentialtrack_app' AND table_name = $1 AND privilege_type = 'UPDATE'
              ORDER BY 1`,
            [table],
          )
        ).rows.map((r) => r.column_name);
      expect(await cols("credential_requirements")).toEqual(["min_days", "min_minutes", "status"]);
    });

    it("an old assessment or minimum-duration requirement can only exist as history (archived)", async () => {
      const insert = async (status: string, cols: string, values: string) => {
        await q("BEGIN");
        try {
          // Triggers off: only the table's own checks decide.
          await q("SET LOCAL session_replication_role = replica");
          await q(
            `INSERT INTO credential_requirements (organization_id, program_id, status, ${cols})
             VALUES ($1, $2, $3, ${values})`,
            [A.id, P2, status],
          );
          return "inserted";
        } catch (e) {
          return (e as { constraint?: string }).constraint;
        } finally {
          await q("ROLLBACK");
        }
      };
      const OLD_ASSESSMENT = `kind, assessment_id`;
      const oldAssessment = `'pass_assessment', '${randomUUID()}'`;
      expect(await insert("active", OLD_ASSESSMENT, oldAssessment)).toBe(
        "credential_requirements_simple",
      );
      expect(await insert("active", "kind, min_days", "'minimum_programme_duration', 30")).toBe(
        "credential_requirements_simple",
      );
      expect(await insert("archived", OLD_ASSESSMENT, oldAssessment)).toBe("inserted");
      expect(await insert("archived", "kind, min_days", "'minimum_programme_duration', 30")).toBe(
        "inserted",
      );
      // The trainer's assessment (no assessment) is allowed.
      expect(await insert("active", "kind", "'pass_assessment'")).toBe("inserted");
    });

    it("the old services and Server Actions are gone", () => {
      for (const name of ["setMinimumDuration", "addAssessmentRequirement"]) {
        expect(req, name).not.toHaveProperty(name);
      }
      for (const name of ["setMinimumDurationAction", "addAssessmentRequirementAction"]) {
        expect(actions, name).not.toHaveProperty(name);
      }
    });
  });

  // ------------------------------------------------------ the trainer's assessment
  describe("the trainer's assessment requirement", () => {
    it("managers add it once per program; listed; audited; a second one is a conflict", async () => {
      await clearRequirements(P);
      expect(
        (await req.listRequirementOptions(actor("coord"), P)).canRequireTrainerAssessment,
      ).toBe(true);
      const r = await req.addTrainerAssessmentRequirement(actor("admin"), P);
      expect(
        (await req.listRequirements(actor("assessor"), P)).find((x) => x.id === r.id),
      ).toMatchObject({
        kind: "pass_assessment",
        course: null,
        module: null,
      });
      expect(await audits(r.id)).toEqual([
        {
          action: "requirement.created",
          actor_user_id: U.admin.id,
          details: { programId: P, kind: "pass_assessment", trainerAssessment: true },
        },
      ]);
      await expect(req.addTrainerAssessmentRequirement(actor("coord"), P)).rejects.toMatchObject({
        code: "CONFLICT",
        message: "The trainer's assessment is already required.",
      });
      expect(
        (await req.listRequirementOptions(actor("coord"), P)).canRequireTrainerAssessment,
      ).toBe(false);
      // Removed, it can be added again.
      await req.removeRequirement(actor("coord"), r.id);
      expect(
        (await req.listRequirementOptions(actor("coord"), P)).canRequireTrainerAssessment,
      ).toBe(true);
      await clearRequirements(P);
    });

    it("refused for assessors, learners and another organization", async () => {
      for (const who of ["assessor", "l1"] as const) {
        await expect(req.addTrainerAssessmentRequirement(actor(who), P2), who).rejects.toBeTruthy();
      }
      await expect(req.addTrainerAssessmentRequirement(actor("ownerB"), P2)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      const n = await q(
        "SELECT count(*)::int AS n FROM credential_requirements WHERE program_id = $1 AND kind = 'pass_assessment'",
        [P2],
      );
      expect(n.rows[0].n).toBe(0);
    });

    it("a new program requires the trainer's assessment automatically", async () => {
      const created = await programsSvc.createProgram(actor("coord"), { name: "Auto program" });
      const list = await req.listRequirements(actor("coord"), created.id);
      expect(list.map((r) => r.kind)).toEqual(["pass_assessment"]);
    });
  });

  // ------------------------------------------------------------------- progress
  describe("progress: the trainer's assessment (staff loader, database results)", () => {
    it("not asked / failed / passed; other learners and enrollments never count", async () => {
      await clearRequirements(P);
      const r = await req.addTrainerAssessmentRequirement(actor("coord"), P);
      const met = async (enrollment: string) => (await itemOf(enrollment, r.id))?.met;

      expect(await met("l1")).toBe(false);
      expect(await assess("l1", "l1", 5)).toMatchObject({ passed: false });
      expect(await met("l1")).toBe(false);
      expect(await assess("l1", "l1", 7)).toMatchObject({ passed: true });
      expect(await met("l1")).toBe(true);
      // Other learner in the same cohort, and the same learner's OTHER enrollment: not met.
      expect(await met("l2")).toBe(false);
      expect(await met("l1k3")).toBe(false);

      // Cohort view agrees, item by item.
      const cohort = await prog.getCohortProgress(access("assessor"), K);
      const byEnrollment = Object.fromEntries(
        cohort.learners.map((l) => [
          l.enrollmentId,
          l.progress.items.find((i) => i.requirementId === r.id)?.met,
        ]),
      );
      expect(byEnrollment[ENR.l1]).toBe(true);
      expect(byEnrollment[ENR.l2]).toBe(false);
      await clearRequirements(P);
    });

    it("course + trainer's assessment: incomplete until both are met, then complete (100%)", async () => {
      await clearRequirements(PX);
      await req.addCourseRequirement(actor("coord"), PX, C1);
      await req.addTrainerAssessmentRequirement(actor("coord"), PX);
      const progress = async () =>
        (await prog.getEnrollmentProgress(access("coord"), ENR.l1x)).enrollment.progress;
      expect(await progress()).toMatchObject({
        applicable: true,
        complete: false,
        metCount: 0,
        totalCount: 2,
      });
      // The learner can only ask once the course is completed.
      await expect(asr.requestAssessment(actor("l1"), ENR.l1x)).rejects.toBeTruthy();
      const { recordCompletion } = await import("@/server/training/completions");
      await recordCompletion(actor("coord"), ENR.l1x, { kind: "course", courseId: C1 });
      expect(await progress()).toMatchObject({ complete: false, metCount: 1, percent: 50 });
      await assess("l1x", "l1", 8);
      expect(await progress()).toMatchObject({ complete: true, percent: 100, metCount: 2 });
      // The learner sees exactly the same result through their own (trusted) path.
      const mine = (await prog.getMyProgress(access("l1"))).enrollments.find(
        (e) => e.enrollmentId === ENR.l1x,
      )!;
      expect(mine.progress).toMatchObject({ complete: true, percent: 100, metCount: 2 });
      expect(mine.requirements.map((r) => r.kind)).toEqual(["course", "pass_assessment"]);
    });
  });

  // ------------------------------------------------------------------ learner view
  describe("learner view (app.my_progress_requirements)", () => {
    it("own requirements with the passed flag only; nothing for others", async () => {
      await clearRequirements(P2);
      const r = await req.addTrainerAssessmentRequirement(actor("coord"), P2);
      const rows = async (who: Who, enrollment: string) =>
        (
          await asApp(who, (db) =>
            db.query("SELECT * FROM app.my_progress_requirements($1, $2)", [A.id, ENR[enrollment]]),
          )
        ).rows;
      expect(
        (await rows("l3", "l3")).map((x) => [x.kind, x.assessment_id, x.assessment_passed]),
      ).toEqual([["pass_assessment", null, false]]);
      await assess("l3", "l3", 9);
      expect((await rows("l3", "l3"))[0].assessment_passed).toBe(true);
      for (const who of ["l1", "coord", "ownerB", "lB"] as const) {
        expect(await rows(who, "l3"), who).toEqual([]);
      }
      const mine = (await prog.getMyProgress(access("l3"))).enrollments.find(
        (e) => e.enrollmentId === ENR.l3,
      )!;
      expect(mine.progress?.items.find((i) => i.requirementId === r.id)?.met).toBe(true);
      await clearRequirements(P2);
    });
  });

  // ------------------------------------------------------------------ live progress
  describe("live progress inputs (app.cohort_progress_inputs) and revisions", () => {
    it("include passed trainer assessments; marking raises the revision; still anonymous", async () => {
      await clearRequirements(P);
      const r = await req.addTrainerAssessmentRequirement(actor("coord"), P);
      const revision = async () =>
        Number(
          (
            await q(
              "SELECT revision FROM cohort_progress_revisions WHERE organization_id = $1 AND cohort_id = $2",
              [A.id, K],
            )
          ).rows[0]?.revision ?? 0,
        );
      const before = await revision();
      expect(await assess("l2", "l2", 10)).toMatchObject({ passed: true });
      expect(await revision()).toBeGreaterThan(before);
      const i = await asApp("coord", async (db) =>
        snapshot.cohortProgressInputsSchema.parse(
          (await db.query("SELECT app.cohort_progress_inputs($1, $2) AS j", [A.id, K])).rows[0].j,
        ),
      );
      expect(i.requirements.find((x) => x.id === r.id)).toMatchObject({
        kind: "pass_assessment",
        assessmentId: null,
      });
      expect(i.passedTrainerAssessments).toContain(ENR.l2);
      const snap = snapshot.buildCohortSnapshot(A.id, K, i);
      expect(snap.learners.find((l) => l.enrollmentId === ENR.l2)).toMatchObject({
        metCount: 1,
        totalCount: 1,
        complete: true,
      });
      const text = JSON.stringify(i);
      for (const u of [U.l1, U.l2]) {
        expect(text).not.toContain(u.id);
        expect(text).not.toContain(u.email);
      }
      await clearRequirements(P);
    });
  });

  // ------------------------------------------------------------- migration 0046 backfill
  describe("migration 0046 backfill (existing programs and courses)", () => {
    /**
     * Replays the backfill exactly as drizzle/0046 runs it (as the migration role, the helper
     * role for the inserts), limited to one new program of this test's organization, and rolls
     * everything back. It once failed on a database with existing courses: the requirements guard
     * locks the course row, which needs the temporary UPDATE grant.
     */
    it("adds the trainer's assessment and every active course of an active program; grants are taken back", async () => {
      const PN = randomUUID();
      const [CN, CArchived] = [randomUUID(), randomUUID()];
      await q(
        "INSERT INTO programs (id, organization_id, name, status) VALUES ($1,$2,'Backfill program','active')",
        [PN, A.id],
      );
      await q(
        `INSERT INTO courses (id, organization_id, program_id, name, position, status) VALUES
           ($1,$3,$4,'Existing course',0,'active'), ($2,$3,$4,'Archived course',1,'active')`,
        [CN, CArchived, A.id, PN],
      );
      await q("UPDATE courses SET status = 'archived' WHERE id = $1", [CArchived]);
      const { readFileSync } = await import("node:fs");
      const text = readFileSync("drizzle/0046_assessment_request_workflow.sql", "utf8");
      const between = (from: string, to: string) => {
        const i = text.indexOf(from);
        const j = text.indexOf(to, i);
        expect(i, from).toBeGreaterThan(-1);
        expect(j, to).toBeGreaterThan(i);
        return text.slice(i, j);
      };
      const grants = between(
        "GRANT INSERT ON public.credential_requirements TO credentialtrack_rls;",
        "GRANT SELECT ON public.cohort_trainers",
      );
      const backfill = between(
        "-- --------------------------------------------- backfill",
        "RESET ROLE;",
      );
      const revokes = text.slice(text.lastIndexOf("RESET ROLE;") + "RESET ROLE;".length);
      // Only this test's organization (other test files use the same database at the same time).
      const scoped = backfill
        .replace("WHERE p.status = 'active'", `WHERE p.id = '${PN}' AND p.status = 'active'`)
        .replace(
          "WHERE c.status = 'active' AND p.status = 'active'",
          `WHERE p.id = '${PN}' AND c.status = 'active' AND p.status = 'active'`,
        );
      expect(scoped.split(PN)).toHaveLength(3);
      expect(revokes).toContain(
        "REVOKE UPDATE (status) ON public.courses FROM credentialtrack_rls;",
      );

      const owner = new pg.Client({ connectionString: TEST_DB.migration });
      await owner.connect();
      try {
        await owner.query("BEGIN");
        await owner.query(grants);
        await owner.query("SET ROLE credentialtrack_rls");
        await owner.query(scoped);
        await owner.query("RESET ROLE");
        await owner.query(revokes);
        // Inside the same transaction (forced RLS: read as the helper role).
        await owner.query("SET ROLE credentialtrack_rls");
        const added = await owner.query(
          `SELECT kind::text, course_id FROM public.credential_requirements
            WHERE program_id = $1 AND status = 'active' ORDER BY kind::text`,
          [PN],
        );
        expect(added.rows).toEqual([
          { kind: "course", course_id: CN },
          { kind: "pass_assessment", course_id: null },
        ]);
        const audit = await owner.query(
          `SELECT count(*)::int AS n FROM public.audit_events
            WHERE organization_id = $1 AND action = 'requirement.created'
              AND details->>'programId' = $2 AND details->>'reason' = 'trainer-assessments'`,
          [A.id, PN],
        );
        expect(audit.rows[0].n).toBe(2);
        await owner.query("RESET ROLE");
        const privileges = await owner.query(
          `SELECT has_any_column_privilege('credentialtrack_rls', 'public.courses', 'UPDATE') AS courses,
                  has_table_privilege('credentialtrack_rls', 'public.credential_requirements', 'INSERT') AS reqs`,
        );
        expect(privileges.rows[0]).toEqual({ courses: false, reqs: false });
      } finally {
        await owner.query("ROLLBACK").catch(() => {});
        await owner.end();
      }
    });
  });

  // ------------------------------------------------------------------ category hours
  describe("hours requirements (retired in Stage 12.12)", () => {
    it("service, Server Action and database all refuse new hours requirements", async () => {
      // The service and the Server Actions have no way to add one any more.
      for (const name of ["setCategoryHours", "setMinimumHours"]) {
        expect(req, name).not.toHaveProperty(name);
      }
      for (const name of ["setCategoryHoursAction", "setMinimumHoursAction"]) {
        expect(actions, name).not.toHaveProperty(name);
      }
      // Directly in the database: an ACTIVE hours requirement breaks credential_requirements_no_hours.
      await asApp("coord", async (db) => {
        for (const cols of ["'min_hours', 60, NULL", "'category_hours', 60, 'practical'"]) {
          const err = await attempt(
            db,
            `INSERT INTO credential_requirements (organization_id, program_id, created_by_user_id,
                                                  kind, min_minutes, hour_category)
             VALUES ($1, $2, $3, ${cols})`,
            [A.id, P2, U.coord.id],
          );
          expect(err, cols).toMatchObject({ code: "23514" });
        }
      });
      expect(
        (
          await q(
            "SELECT count(*)::int AS n FROM credential_requirements WHERE program_id = $1 AND kind IN ('min_hours','category_hours')",
            [P2],
          )
        ).rows[0].n,
      ).toBe(0);
    });
  });

  // ------------------------------------------------------------- certificate settings
  describe("program certificate settings", () => {
    it("defaults, valid changes (audited by field name), never-expires, database checks", async () => {
      const p = await programsSvc.getProgram(actor("coord"), P);
      expect(p).toMatchObject({
        certificateTitle: "Certificate of Completion",
        certificateValidityMonths: null,
      });
      const u = await programsSvc.updateProgram(actor("coord"), P, {
        certificateTitle: "Certificate in Clinical Training",
        certificateValidityMonths: 24,
      });
      expect(u).toMatchObject({
        certificateTitle: "Certificate in Clinical Training",
        certificateValidityMonths: 24,
      });
      const ev = (await audits(P)).filter((e) => e.action === "program.updated").at(-1);
      expect(ev?.details).toEqual({ fields: ["certificateTitle", "certificateValidityMonths"] });
      expect(JSON.stringify(ev)).not.toContain("Clinical Training");
      // Back to "never expires".
      expect(
        (await programsSvc.updateProgram(actor("admin"), P, { certificateValidityMonths: null }))
          .certificateValidityMonths,
      ).toBeNull();
      await asApp("coord", async (db) => {
        for (const [sql, value] of [
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", "  "],
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", "x".repeat(201)],
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", " padded "],
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", "bad\u0007title"],
          ["UPDATE programs SET certificate_validity_months = $2 WHERE id = $1", 0],
          ["UPDATE programs SET certificate_validity_months = $2 WHERE id = $1", 121],
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", null],
        ] as const) {
          expect((await attempt(db, sql, [P, value]))?.code, String(value)).toMatch(/23514|23502/);
        }
      });
      // Assessors and learners cannot change them (RLS); other organizations see nothing.
      for (const who of ["assessor", "l1", "ownerB"] as const) {
        await asApp(who, async (db) => {
          const r = await db.query(
            "UPDATE programs SET certificate_title = 'Hacked' WHERE id = $1",
            [P],
          );
          expect(r.rowCount, who).toBe(0);
        });
      }
      expect(
        (await q("SELECT certificate_title FROM programs WHERE id = $1", [P])).rows[0],
      ).toEqual({
        certificate_title: "Certificate in Clinical Training",
      });
    });

    it("API: PATCH validates (400), managers only (403), other organization 404", async () => {
      const ok = await api(
        "program",
        "PATCH",
        "owner",
        { programId: P2 },
        {
          certificateTitle: "  Advanced Clinical Practice Certificate  ",
          certificateValidityMonths: 12,
        },
      );
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({
        certificateTitle: "Advanced Clinical Practice Certificate",
        certificateValidityMonths: 12,
      });
      for (const body of [
        { certificateTitle: "" },
        { certificateTitle: "   " },
        { certificateTitle: "x".repeat(201) },
        { certificateTitle: "line\nbreak" },
        { certificateValidityMonths: 0 },
        { certificateValidityMonths: 121 },
        { certificateValidityMonths: 1.5 },
        { certificateValidityMonths: "12" },
      ]) {
        expect(
          (await api("program", "PATCH", "owner", { programId: P2 }, body)).status,
          JSON.stringify(body).slice(0, 40),
        ).toBe(400);
      }
      expect(
        (
          await api(
            "program",
            "PATCH",
            "owner",
            { programId: P2 },
            { certificateValidityMonths: null },
          )
        ).body.data.certificateValidityMonths,
      ).toBeNull();
      for (const who of ["assessor", "l1"] as const) {
        expect(
          (await api("program", "PATCH", who, { programId: P2 }, { certificateTitle: "x" })).status,
          who,
        ).toBe(403);
      }
      expect(
        (await api("program", "PATCH", "ownerB", { programId: P2 }, { certificateTitle: "x" }))
          .status,
      ).toBe(404);
      expect((await api("program", "GET", "assessor", { programId: P2 })).body.data).toMatchObject({
        certificateTitle: "Advanced Clinical Practice Certificate",
      });
    });
  });

  // ------------------------------------------------------------------ Server Actions
  describe("Server Actions", () => {
    it("the trainer's assessment requirement and certificate settings; refusals explained", async () => {
      await clearRequirements(P);
      const fd = (entries: Record<string, string>) => {
        const f = new FormData();
        for (const [k, v] of Object.entries(entries)) f.set(k, v);
        return f;
      };
      as("coord");
      expect(await actions.addTrainerAssessmentRequirementAction(A.slug, P)).toEqual({
        status: "success",
        message: "The trainer's assessment is required again.",
      });
      expect(await actions.addTrainerAssessmentRequirementAction(A.slug, P)).toMatchObject({
        status: "error",
      });
      expect(
        await actions.updateCertificateSettingsAction(
          A.slug,
          P,
          idle,
          fd({ certificateTitle: "Certificate of Completion", certificateValidityMonths: "" }),
        ),
      ).toEqual({
        status: "success",
        message: 'Certificate settings saved: "Certificate of Completion", never expires.',
      });
      expect(
        await actions.updateCertificateSettingsAction(
          A.slug,
          P,
          idle,
          fd({ certificateTitle: "", certificateValidityMonths: "500" }),
        ),
      ).toMatchObject({ status: "error" });
      await clearRequirements(P);
      for (const who of ["assessor", "l1"] as const) {
        as(who);
        expect(await actions.addTrainerAssessmentRequirementAction(A.slug, P), who).toEqual({
          status: "error",
          message: "You do not have permission to manage credential requirements.",
        });
        expect(
          await actions.updateCertificateSettingsAction(
            A.slug,
            P,
            idle,
            fd({ certificateTitle: "x" }),
          ),
        ).toEqual({
          status: "error",
          message: "You do not have permission to change certificate settings.",
        });
      }
    });
  });
});
