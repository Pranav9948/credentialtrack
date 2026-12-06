import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 11.3: assessment attempts and scoring (drizzle/0027_assessment_attempts.sql +
 * assessment-attempts.ts). PostgreSQL calculates every total, percentage and pass/fail; these
 * tests prove it, plus limits, concurrency (separate connections), self-assessment, who may
 * record / void, history, learner visibility, tenant isolation, audit, guards, API and actions.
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

describe.skipIf(!hasTestDatabase)("assessment attempts (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  type Assessment = import("@/server/training/assessments").Assessment;
  let svc: typeof import("@/server/training/assessments");
  let att: typeof import("@/server/training/assessment-attempts");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let routes: Record<string, Record<string, Handler>>;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t113-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T113 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    trainer: mk("trainer"), // assessor, ACTIVE trainer of cohort K
    assessor2: mk("assessor2"), // assessor, not a trainer of K
    l1: mk("l1"), // K (program P)
    l2: mk("l2"), // K
    lw: mk("lw"), // K, withdrawn
    lself: mk("lself"), // K, later promoted to coordinator (self-assessment)
    l3: mk("l3"), // K2 (program P2)
    ownerB: mk("ownerb"),
    lB: mk("lb"), // KB (organization B)
  };
  type Who = keyof typeof U;
  const ROLE: Record<Who, "owner" | "admin" | "coordinator" | "assessor" | "learner"> = {
    owner: "owner",
    admin: "admin",
    coord: "coordinator",
    trainer: "assessor",
    assessor2: "assessor",
    l1: "learner",
    l2: "learner",
    lw: "learner",
    lself: "learner",
    l3: "learner",
    ownerB: "owner",
    lB: "learner",
  };
  const A = { id: randomUUID(), slug: `t113-${run}-a` };
  const B = { id: randomUUID(), slug: `t113-${run}-b` };
  const inB = (u: Who) => u === "ownerB" || u === "lB";
  const orgOf = (u: Who) => (inB(u) ? B : A);
  const [P, P2, PB] = [randomUUID(), randomUUID(), randomUUID()];
  const [K, K2, KB] = [randomUUID(), randomUUID(), randomUUID()];
  const ENR: Record<string, string> = {};
  const idle = { status: "idle" as const };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: orgOf(u).id }, role: ROLE[u] });
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  const recordSql = "SELECT app.record_assessment_attempt($1, $2, $3, $4::jsonb, $5) AS id";
  const voidSql = "SELECT app.void_assessment_attempt($1, $2, $3) AS id";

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
  /** Superuser with u's app context: no grants or RLS - only guards and constraints apply. */
  async function asSuper<T>(u: Who, fn: (db: pg.PoolClient) => Promise<T>) {
    await q("BEGIN");
    try {
      await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
        U[u].id,
        orgOf(u).id,
      ]);
      return await fn(admin as unknown as pg.PoolClient);
    } finally {
      await q("ROLLBACK");
    }
  }
  /** A new assessment in program P (or `program`), created by the coordinator. */
  const newAssessment = (
    over: {
      passMark?: number;
      maxAttempts?: number;
      criteria?: { name: string; maxPoints: number }[];
      program?: string;
      by?: Who;
    } = {},
  ): Promise<Assessment> =>
    svc.createAssessment(actor(over.by ?? "coord"), over.program ?? P, {
      title: `Assessment ${randomUUID().slice(0, 8)}`,
      passMark: over.passMark ?? 70,
      maxAttempts: over.maxAttempts ?? 3,
      criteria: over.criteria ?? HAND_HYGIENE,
    });
  const HAND_HYGIENE = [
    { name: "Hand preparation", maxPoints: 10 },
    { name: "Correct handwashing technique", maxPoints: 20 },
    { name: "Infection prevention", maxPoints: 20 },
    { name: "Final evaluation", maxPoints: 50 },
  ];
  const scoresFor = (a: Assessment, points: number[]) =>
    a.criteria.map((c, i) => ({ criterionId: c.id, points: points[i] }));
  const record = (u: Who, learner: string, a: Assessment, points: number[], note?: string) =>
    att.recordAttempt(actor(u), ENR[learner], a.id, { scores: scoresFor(a, points), note });
  /** The raw database message behind a service rejection (or the error's own message). */
  const rawError = async (p: Promise<unknown>) => {
    try {
      await p;
      return "(no error)";
    } catch (e) {
      const err = e as { message: string; code?: string; cause?: { message?: string } };
      return err.cause?.message ?? err.message;
    }
  };
  const dbRecord = (
    db: pg.PoolClient,
    learner: string,
    assessmentId: string,
    scores: unknown,
    org = A.id,
  ) =>
    attempt(db, recordSql, [
      org,
      ENR[learner],
      assessmentId,
      typeof scores === "string" ? scores : JSON.stringify(scores),
      null,
    ]);
  const attemptAudits = (attemptId: string) =>
    q(
      "SELECT action, actor_user_id, target_type, details FROM audit_events WHERE target_id = $1 ORDER BY created_at, id",
      [attemptId],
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
    const req = new NextRequest("http://localhost:3000/api/v1/x", {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await routes[route][method](req, {
      params: Promise.resolve({ slug: orgOf(u).slug, ...params }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/assessments");
    att = await import("@/server/training/assessment-attempts");
    actions = await import("@/app/org/[slug]/_training/actions");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    routes = {
      staff: await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/assessments/route"),
      record:
        await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/assessments/[assessmentId]/attempts/route"),
      void: await import("@/app/api/v1/orgs/[slug]/assessment-attempts/[attemptId]/void/route"),
      mine: await import("@/app/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/assessment-attempts/route"),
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
         ($1,$2,'T113 A',$5), ($3,$4,'T113 B',$6)`,
      [A.id, A.slug, B.id, B.slug, U.owner.id, U.ownerB.id],
    );
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        orgOf(u).id,
        U[u].id,
        ROLE[u],
      ]);
    }
    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$4,'Clinical Basics','active'), ($2,$4,'Second program','active'),
         ($3,$5,'Org B program','active')`,
      [P, P2, PB, A.id, B.id],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$4,$6,'K', current_date - 30, current_date + 30, 'active'),
         ($2,$4,$7,'K2', current_date - 30, current_date + 30, 'active'),
         ($3,$5,$8,'KB', current_date - 30, current_date + 30, 'active')`,
      [K, K2, KB, A.id, B.id, P, P2, PB],
    );
    const enroll = async (u: Who, cohort: string) => {
      await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
        inB(u) ? U.ownerB.id : U.owner.id,
        orgOf(u).id,
      ]);
      ENR[u] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [orgOf(u).id, cohort, U[u].id],
        )
      ).rows[0].id;
    };
    for (const u of ["l1", "l2", "lw", "lself"] as const) await enroll(u, K);
    await enroll("l3", K2);
    await enroll("lB", KB);
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    await q("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [ENR.lw]);
    await q(
      "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
      [A.id, K, U.trainer.id],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t113-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------- privileges and functions
  describe("database: privileges, functions, RLS", () => {
    it("the app role can only READ attempts and scores (no INSERT/UPDATE/DELETE, even as owner)", async () => {
      for (const t of ["assessment_attempts", "assessment_attempt_scores"]) {
        const { rows } = await q(
          `SELECT privilege_type FROM information_schema.role_table_grants
            WHERE grantee = 'credentialtrack_app' AND table_name = $1 ORDER BY 1`,
          [t],
        );
        expect(
          rows.map((r) => r.privilege_type),
          t,
        ).toEqual(["SELECT"]);
      }
      const a = await newAssessment();
      await asApp("owner", async (db) => {
        expect(
          (
            await attempt(
              db,
              `INSERT INTO assessment_attempts (organization_id, assessment_id, enrollment_id,
                 learner_user_id, attempt_number, total_points, possible_points, pass_mark)
               VALUES ($1,$2,$3,$4,1,100,100,70)`,
              [A.id, a.id, ENR.l1, U.l1.id],
            )
          )?.code,
        ).toBe("42501");
        for (const sql of [
          "UPDATE assessment_attempts SET total_points = 100",
          "DELETE FROM assessment_attempts",
          "UPDATE assessment_attempt_scores SET points = 1",
          "DELETE FROM assessment_attempt_scores",
        ]) {
          expect((await attempt(db, sql))?.code, sql).toBe("42501");
        }
      });
    });

    it("trusted functions: helper-role owner, fixed search_path, no PUBLIC execute; guards internal", async () => {
      const { rows } = await q(
        `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig,
                p.proacl::text AS acl,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app'
            AND p.proname IN ('can_record_assessment', 'assessment_has_attempts',
                              'assessment_attempts_guard', 'assessment_attempt_scores_guard',
                              'record_assessment_attempt', 'void_assessment_attempt',
                              'my_assessment_attempts')
          ORDER BY p.proname`,
      );
      expect(rows.map((r) => [r.proname, r.app])).toEqual([
        ["assessment_attempt_scores_guard", false],
        ["assessment_attempts_guard", false],
        ["assessment_has_attempts", false],
        ["can_record_assessment", true],
        ["my_assessment_attempts", true],
        ["record_assessment_attempt", true],
        ["void_assessment_attempt", true],
      ]);
      for (const r of rows) {
        expect(r, r.proname).toMatchObject({ prosecdef: true, owner: "credentialtrack_rls" });
        expect(r.proconfig).toEqual(["search_path=pg_catalog"]);
        expect(r.acl).not.toMatch(/(^|[{,])=X/);
      }
      const rls = await q(
        "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('assessment_attempts','assessment_attempt_scores') ORDER BY 1",
      );
      expect(rls.rows).toHaveLength(2);
      expect(rls.rows.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
      // Score and result are GENERATED by PostgreSQL - nobody can write them.
      const gen = await q(
        `SELECT column_name, is_generated FROM information_schema.columns
          WHERE table_name = 'assessment_attempts' AND column_name IN ('score_percent','passed')
          ORDER BY 1`,
      );
      expect(gen.rows).toEqual([
        { column_name: "passed", is_generated: "ALWAYS" },
        { column_name: "score_percent", is_generated: "ALWAYS" },
      ]);
    });

    it("RLS: staff read attempts and scores; learners and other organizations read nothing", async () => {
      const a = await newAssessment();
      const t = await record("coord", "l2", a, [10, 20, 20, 50], "Staff-only note");
      for (const who of ["owner", "admin", "coord", "trainer", "assessor2"] as const) {
        await asApp(who, async (db) => {
          expect(
            (await db.query("SELECT id FROM assessment_attempts WHERE id = $1", [t.id])).rowCount,
            who,
          ).toBe(1);
          expect(
            (
              await db.query("SELECT 1 FROM assessment_attempt_scores WHERE attempt_id = $1", [
                t.id,
              ])
            ).rowCount,
          ).toBe(4);
        });
      }
      for (const who of ["l2", "l1", "ownerB", null] as const) {
        await asApp(who, async (db) => {
          expect(
            (await db.query("SELECT id FROM assessment_attempts WHERE id = $1", [t.id])).rowCount,
            String(who),
          ).toBe(0);
          expect(
            (
              await db.query("SELECT 1 FROM assessment_attempt_scores WHERE attempt_id = $1", [
                t.id,
              ])
            ).rowCount,
          ).toBe(0);
        });
      }
    });
  });

  // --------------------------------------------------------------------- scoring
  describe("trusted score calculation and pass/fail", () => {
    it("72/100 with pass mark 70: 72% passed; totals, per-criterion points and audit from the database", async () => {
      const a = await newAssessment();
      const t = await record("trainer", "l1", a, [8, 15, 14, 35], "Good technique");
      expect(t).toMatchObject({
        attemptNumber: 1,
        status: "recorded",
        totalPoints: 72,
        possiblePoints: 100,
        passMark: 70,
        scorePercent: 72,
        passed: true,
        note: "Good technique",
        recordedBy: { id: U.trainer.id, name: U.trainer.name },
        voidedAt: null,
        voidReason: null,
      });
      expect(t.scores.map((s) => [s.name, s.points, s.maxPoints])).toEqual([
        ["Hand preparation", 8, 10],
        ["Correct handwashing technique", 15, 20],
        ["Infection prevention", 14, 20],
        ["Final evaluation", 35, 50],
      ]);
      const row = (
        await q(
          "SELECT recorded_by_user_id, learner_user_id, recorded_at FROM assessment_attempts WHERE id = $1",
          [t.id],
        )
      ).rows[0];
      expect(row.recorded_by_user_id).toBe(U.trainer.id);
      expect(row.learner_user_id).toBe(U.l1.id);
      expect(await attemptAudits(t.id)).toEqual([
        {
          action: "assessment.attempt_recorded",
          actor_user_id: U.trainer.id,
          target_type: "assessment_attempt",
          details: {
            attemptId: t.id,
            assessmentId: a.id,
            enrollmentId: ENR.l1,
            learnerUserId: U.l1.id,
            attemptNumber: 1,
            totalPoints: 72,
            possiblePoints: 100,
            scorePercent: 72,
            passed: true,
          },
        },
      ]);
      // The free-text note never reaches the audit log.
      expect(JSON.stringify(await attemptAudits(t.id))).not.toContain("Good technique");
    });

    it("boundaries: 139/200 = 69.5% fails at 70 (rounded DOWN to 69), 140/200 = 70% passes", async () => {
      const crit = [
        { name: "Theory", maxPoints: 100 },
        { name: "Practice", maxPoints: 100 },
      ];
      const a = await newAssessment({ criteria: crit, maxAttempts: 5 });
      const low = await record("coord", "l2", a, [70, 69]);
      expect(low).toMatchObject({ totalPoints: 139, possiblePoints: 200, scorePercent: 69 });
      expect(low.passed).toBe(false);
      const exact = await record("coord", "l2", a, [70, 70]);
      expect(exact).toMatchObject({ totalPoints: 140, scorePercent: 70, passed: true });
      const zero = await record("coord", "l2", a, [0, 0]);
      expect(zero).toMatchObject({ totalPoints: 0, scorePercent: 0, passed: false });
      const full = await record("coord", "l2", a, [100, 100]);
      expect(full).toMatchObject({ totalPoints: 200, scorePercent: 100, passed: true });
    });

    it("exact pass/fail without rounding: 2/3 at pass mark 67 fails (66.67%), 1/3 at 33 passes (33.3%)", async () => {
      const three = [{ name: "Only", maxPoints: 3 }];
      const a67 = await newAssessment({ criteria: three, passMark: 67 });
      const t1 = await record("coord", "l2", a67, [2]);
      expect(t1).toMatchObject({ totalPoints: 2, possiblePoints: 3, scorePercent: 66 });
      expect(t1.passed).toBe(false);
      const a33 = await newAssessment({ criteria: three, passMark: 33 });
      expect(await record("coord", "l2", a33, [1])).toMatchObject({
        scorePercent: 33,
        passed: true,
      });
      // Pass mark 100: only full marks pass.
      const a100 = await newAssessment({
        criteria: [{ name: "Only", maxPoints: 1000 }],
        passMark: 100,
      });
      expect((await record("coord", "l2", a100, [999])).passed).toBe(false);
      expect((await record("coord", "l2", a100, [1000])).passed).toBe(true);
    });

    it("the database recalculates even if a superuser writes misleading totals (generated columns)", async () => {
      const a = await newAssessment({ criteria: [{ name: "Only", maxPoints: 10 }] });
      await asSuper("coord", async (db) => {
        expect(
          (
            await attempt(
              db,
              `INSERT INTO assessment_attempts (organization_id, assessment_id, enrollment_id,
                 learner_user_id, attempt_number, total_points, possible_points, pass_mark, passed)
               VALUES ($1,$2,$3,$4,1,1,10,70,true)`,
              [A.id, a.id, ENR.l2, U.l2.id],
            )
          )?.message,
        ).toMatch(/cannot insert a non-DEFAULT value into column "passed"|generated column/);
        const { rows } = await db.query(
          `INSERT INTO assessment_attempts (organization_id, assessment_id, enrollment_id,
             learner_user_id, attempt_number, total_points, possible_points, pass_mark)
           VALUES ($1,$2,$3,$4,1,7,10,70) RETURNING score_percent, passed, recorded_by_user_id`,
          [A.id, a.id, ENR.l2, U.l2.id],
        );
        expect(rows[0]).toEqual({
          score_percent: 70,
          passed: true,
          recorded_by_user_id: U.coord.id,
        });
      });
    });
  });

  // ---------------------------------------------------------------- invalid scores
  describe("invalid criterion scores (refused by the database)", () => {
    it("missing, extra, duplicate, foreign, negative, above maximum, fractional, text, malformed", async () => {
      const a = await newAssessment();
      const other = await newAssessment();
      const ok = scoresFor(a, [5, 5, 5, 5]);
      const EXACTLY = "Score every criterion exactly once";
      const POINTS = "Points must be whole numbers from 0 to the criterion maximum";
      const cases: [string, unknown, string][] = [
        ["missing criterion", ok.slice(0, 3), EXACTLY],
        ["duplicate criterion", [...ok.slice(0, 3), ok[0]], EXACTLY],
        ["extra criterion", [...ok, { criterionId: other.criteria[0].id, points: 1 }], EXACTLY],
        [
          "another assessment's criterion",
          [...ok.slice(0, 3), { criterionId: other.criteria[3].id, points: 1 }],
          EXACTLY,
        ],
        [
          "unknown criterion",
          [...ok.slice(0, 3), { criterionId: randomUUID(), points: 1 }],
          EXACTLY,
        ],
        ["empty list", [], EXACTLY],
        ["not an array", { criterionId: ok[0].criterionId, points: 1 }, EXACTLY],
        ["null", "null", EXACTLY],
        ["bad id", [...ok.slice(0, 3), { criterionId: "abc", points: 1 }], EXACTLY],
        ["not an object", [...ok.slice(0, 3), 5], EXACTLY],
        ["negative", scoresFor(a, [-1, 5, 5, 5]), POINTS],
        ["above criterion maximum", scoresFor(a, [11, 5, 5, 5]), POINTS],
        ["above 1000", scoresFor(a, [5, 5, 5, 1001]), POINTS],
        ["fractional", scoresFor(a, [5.5, 5, 5, 5]), POINTS],
        ["text", [{ ...ok[0], points: "5" }, ...ok.slice(1)], POINTS],
        ["missing points", [{ criterionId: ok[0].criterionId }, ...ok.slice(1)], POINTS],
        ["null points", [{ ...ok[0], points: null }, ...ok.slice(1)], POINTS],
      ];
      await asApp("coord", async (db) => {
        for (const [label, scores, message] of cases) {
          expect((await dbRecord(db, "l1", a.id, scores))?.message ?? "(recorded)", label).toBe(
            message,
          );
        }
        // Nothing was written by any of them.
        expect(
          (await db.query("SELECT 1 FROM assessment_attempts WHERE assessment_id = $1", [a.id]))
            .rowCount,
        ).toBe(0);
      });
    });

    it("the service maps database refusals to clear 422 messages", async () => {
      const a = await newAssessment();
      await expect(
        att.recordAttempt(actor("coord"), ENR.l1, a.id, {
          scores: scoresFor(a, [11, 5, 5, 5]),
        }),
      ).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: "Points must be whole numbers from 0 to the criterion maximum",
        }),
      });
      const res = await api(
        "record",
        "POST",
        "coord",
        { enrollmentId: ENR.l1, assessmentId: a.id },
        { scores: scoresFor(a, [5, 5, 5]).slice(0, 3) },
      );
      expect(res.status).toBe(422);
      expect(res.body.error.message).toBe("Score every criterion exactly once.");
    });
  });

  // ----------------------------------------------------------------- attempt limits
  describe("maximum attempts, numbering and voided attempts", () => {
    it("stops at the maximum; voided attempts do not count but keep their number", async () => {
      const a = await newAssessment({ maxAttempts: 2 });
      const t1 = await record("coord", "l1", a, [1, 1, 1, 1]);
      const t2 = await record("coord", "l1", a, [2, 2, 2, 2]);
      expect([t1.attemptNumber, t2.attemptNumber]).toEqual([1, 2]);
      expect(await rawError(record("coord", "l1", a, [3, 3, 3, 3]))).toBe(
        "This learner has used all attempts for this assessment",
      );
      // Another learner has their own limit.
      expect((await record("coord", "l2", a, [3, 3, 3, 3])).attemptNumber).toBe(1);
      // Void one: a new attempt is allowed and gets number 3 (numbers never repeat).
      await att.voidAttempt(actor("coord"), t1.id, "Recorded for the wrong learner");
      const t3 = await record("coord", "l1", a, [4, 4, 4, 4]);
      expect(t3.attemptNumber).toBe(3);
      expect(await rawError(record("coord", "l1", a, [3, 3, 3, 3]))).toBe(
        "This learner has used all attempts for this assessment",
      );
      const list = (await att.listEnrollmentAssessments(actor("coord"), ENR.l1)).find(
        (x) => x.id === a.id,
      )!;
      expect(list).toMatchObject({ attemptsUsed: 2, attemptsLeft: 0, maxAttempts: 2 });
      expect(list.attempts.map((t) => [t.attemptNumber, t.status])).toEqual([
        [1, "voided"],
        [2, "recorded"],
        [3, "recorded"],
      ]);
    });

    it("passed = at least one NON-voided passing attempt", async () => {
      const a = await newAssessment({ maxAttempts: 3 });
      const pass = await record("coord", "l2", a, [10, 20, 20, 50]);
      await record("coord", "l2", a, [0, 0, 0, 0]);
      const view = async () =>
        (await att.listEnrollmentAssessments(actor("coord"), ENR.l2)).find((x) => x.id === a.id)!;
      expect((await view()).passed).toBe(true);
      await att.voidAttempt(actor("admin"), pass.id, "Assessor misread the form");
      expect((await view()).passed).toBe(false);
    });

    it("the attempts guard enforces the limit on direct inserts too (superuser)", async () => {
      const a = await newAssessment({
        maxAttempts: 1,
        criteria: [{ name: "Only", maxPoints: 10 }],
      });
      await record("coord", "l2", a, [5]);
      await asSuper("coord", async (db) => {
        expect(
          (
            await attempt(
              db,
              `INSERT INTO assessment_attempts (organization_id, assessment_id, enrollment_id,
                 learner_user_id, attempt_number, total_points, possible_points, pass_mark)
               VALUES ($1,$2,$3,$4,2,5,10,70)`,
              [A.id, a.id, ENR.l2, U.l2.id],
            )
          )?.message,
        ).toBe("This learner has used all attempts for this assessment");
      });
    });
  });

  // ------------------------------------------------------------------ concurrency
  describe("concurrent submissions (separate database connections)", () => {
    /** Wait until `pid` is blocked on a lock (or fail after ~5 s). */
    const waitForLock = async (pid: number) => {
      for (let i = 0; i < 100; i++) {
        const { rows } = await q("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [
          pid,
        ]);
        if (rows[0]?.wait_event_type === "Lock") return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`backend ${pid} never waited for a lock`);
    };

    it("two simultaneous recordings: the second waits, then fails on the unique number; one attempt, one audit event", async () => {
      const a = await newAssessment({ maxAttempts: 1 });
      const c1 = await appPool.connect();
      const c2 = await appPool.connect();
      try {
        await c1.query("BEGIN");
        await setCtx(c1, "coord");
        await c2.query("BEGIN");
        await setCtx(c2, "owner");
        const scores = JSON.stringify(scoresFor(a, [10, 20, 20, 50]));
        const first = await c1.query(recordSql, [A.id, ENR.l1, a.id, scores, null]);
        expect(first.rows[0].id).toBeTruthy();
        const pid2 = (await c2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        const second = c2.query(recordSql, [A.id, ENR.l1, a.id, scores, null]).then(
          () => null,
          (e: { code?: string; constraint?: string }) => e,
        );
        await waitForLock(pid2);
        await c1.query("COMMIT");
        const err = await second;
        expect(err).toMatchObject({ code: "23505", constraint: "assessment_attempts_number_key" });
        await c2.query("ROLLBACK");
      } finally {
        await c1.query("ROLLBACK").catch(() => {});
        await c2.query("ROLLBACK").catch(() => {});
        c1.release();
        c2.release();
      }
      const { rows } = await q("SELECT id FROM assessment_attempts WHERE assessment_id = $1", [
        a.id,
      ]);
      expect(rows).toHaveLength(1);
      const ev = await q(
        "SELECT 1 FROM audit_events WHERE action = 'assessment.attempt_recorded' AND details->>'assessmentId' = $1",
        [a.id],
      );
      expect(ev.rowCount).toBe(1);
    });

    it("service: parallel recordings never exceed the limit; the loser gets a clear conflict or limit error", async () => {
      const a = await newAssessment({ maxAttempts: 1 });
      const results = await Promise.allSettled([
        record("coord", "l2", a, [1, 1, 1, 1]),
        record("owner", "l2", a, [2, 2, 2, 2]),
        record("admin", "l2", a, [3, 3, 3, 3]),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results.filter((x) => x.status === "rejected")) {
        const reason = (r as PromiseRejectedResult).reason;
        const msg = reason.cause?.message ?? reason.message;
        expect([
          "Another attempt was just recorded for this learner. Refresh and check before recording again.",
          "This learner has used all attempts for this assessment",
        ]).toContain(msg);
      }
      expect(
        (await q("SELECT 1 FROM assessment_attempts WHERE assessment_id = $1", [a.id])).rowCount,
      ).toBe(1);
    });

    it("a pass-mark change waiting on an in-flight recording is refused once the attempt commits (freeze race closed)", async () => {
      const a = await newAssessment();
      const c1 = await appPool.connect();
      const c2 = await appPool.connect();
      try {
        await c1.query("BEGIN");
        await setCtx(c1, "coord");
        await c2.query("BEGIN");
        await setCtx(c2, "owner");
        await c1.query(recordSql, [
          A.id,
          ENR.l1,
          a.id,
          JSON.stringify(scoresFor(a, [1, 1, 1, 1])),
          null,
        ]);
        const pid2 = (await c2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        const update = c2
          .query("SELECT app.assessment_update($1, $2, NULL, $3, NULL, 50, 3) AS id", [
            A.id,
            a.id,
            a.title,
          ])
          .then(
            () => null,
            (e: { message: string }) => e,
          );
        await waitForLock(pid2);
        await c1.query("COMMIT");
        expect((await update)?.message).toBe("The pass mark cannot change after the first attempt");
      } finally {
        await c1.query("ROLLBACK").catch(() => {});
        await c2.query("ROLLBACK").catch(() => {});
        c1.release();
        c2.release();
      }
      expect((await q("SELECT pass_mark FROM assessments WHERE id = $1", [a.id])).rows[0]).toEqual({
        pass_mark: 70,
      });
    });
  });

  // ------------------------------------------------------------ who may record
  describe("authorization and self-assessment", () => {
    it("managers and the cohort's active trainer may record; other assessors, learners, other orgs and no context may not", async () => {
      const a = await newAssessment({ maxAttempts: 10 });
      for (const who of ["owner", "admin", "coord", "trainer"] as const) {
        expect((await record(who, "l1", a, [1, 1, 1, 1])).recordedBy?.id, who).toBe(U[who].id);
      }
      // Service: clear 403 before the database.
      await expect(record("assessor2", "l1", a, [1, 1, 1, 1])).rejects.toMatchObject({
        code: "FORBIDDEN",
        message:
          "Only trainers of this learner's cohort, coordinators, admins and owners can record attempts.",
      });
      // A learner cannot even see another learner's enrollment (RLS) - not found. (The API and
      // Server Actions stop learners earlier with 403: they lack assessments:conduct.)
      await expect(record("l2", "l1", a, [1, 1, 1, 1])).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      // Database: the trusted function returns NULL for everyone not allowed.
      const scores = scoresFor(a, [1, 1, 1, 1]);
      for (const who of ["assessor2", "l2", "l1"] as const) {
        await asApp(who, async (db) => {
          const r = await db.query(recordSql, [A.id, ENR.l1, a.id, JSON.stringify(scores), null]);
          expect(r.rows[0].id, who).toBeNull();
        });
      }
      await asApp("ownerB", async (db) => {
        for (const org of [A.id, B.id]) {
          const r = await db.query(recordSql, [org, ENR.l1, a.id, JSON.stringify(scores), null]);
          expect(r.rows[0].id).toBeNull();
        }
      });
      await asApp(null, async (db) => {
        const r = await db.query(recordSql, [A.id, ENR.l1, a.id, JSON.stringify(scores), null]);
        expect(r.rows[0].id).toBeNull();
      });
      // An archived trainer assignment no longer allows recording.
      await q(
        "UPDATE cohort_trainers SET status = 'archived' WHERE cohort_id = $1 AND user_id = $2",
        [K, U.trainer.id],
      );
      try {
        await expect(record("trainer", "l1", a, [1, 1, 1, 1])).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      } finally {
        // Removed assignments are permanent (Stage 7): assign the trainer again.
        await q(
          "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
          [A.id, K, U.trainer.id],
        );
      }
      // The trainer of K is not a trainer of K2.
      const a2 = await newAssessment({ program: P2 });
      await expect(record("trainer", "l3", a2, [1, 1, 1, 1])).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    });

    it("self-assessment is refused at every layer (a learner promoted to coordinator)", async () => {
      const a = await newAssessment();
      await q(
        "UPDATE memberships SET role = 'coordinator' WHERE organization_id = $1 AND user_id = $2",
        [A.id, U.lself.id],
      );
      try {
        const self = { ...actor("lself"), role: "coordinator" as const };
        await expect(
          att.recordAttempt(self, ENR.lself, a.id, { scores: scoresFor(a, [10, 20, 20, 50]) }),
        ).rejects.toMatchObject({ code: "FORBIDDEN", message: "You cannot assess yourself." });
        await asApp("lself", async (db) => {
          const e = await dbRecord(db, "lself", a.id, scoresFor(a, [10, 20, 20, 50]));
          expect(e).toMatchObject({ code: "42501", message: "You cannot assess yourself" });
        });
        // Direct insert (superuser, the guard): refused too.
        await asSuper("lself", async (db) => {
          const e = await attempt(
            db,
            `INSERT INTO assessment_attempts (organization_id, assessment_id, enrollment_id,
               learner_user_id, attempt_number, total_points, possible_points, pass_mark)
             VALUES ($1,$2,$3,$4,1,100,100,70)`,
            [A.id, a.id, ENR.lself, U.lself.id],
          );
          expect(e?.message).toBe("You cannot assess yourself");
        });
        // Others may still assess them.
        expect((await record("coord", "lself", a, [10, 20, 20, 50])).passed).toBe(true);
      } finally {
        await q(
          "UPDATE memberships SET role = 'learner' WHERE organization_id = $1 AND user_id = $2",
          [A.id, U.lself.id],
        );
      }
      // The table CHECK constraint is the last line of defence.
      const { rows } = await q(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'assessment_attempts_no_self'",
      );
      expect(rows[0].def).toContain("recorded_by_user_id IS DISTINCT FROM learner_user_id");
    });

    it("enrollment and assessment rules: inactive enrollment, other program, archived assessment, other org's ids", async () => {
      const a = await newAssessment();
      expect(await rawError(record("coord", "lw", a, [1, 1, 1, 1]))).toBe(
        "Attempts can only be recorded for active enrollments",
      );
      expect(await rawError(record("coord", "l3", a, [1, 1, 1, 1]))).toBe(
        "This assessment is not part of the learner's program",
      );
      const archived = await newAssessment();
      await svc.setAssessmentStatus(actor("coord"), archived.id, "archived");
      expect(await rawError(record("coord", "l1", archived, [1, 1, 1, 1]))).toBe(
        "Archived assessments cannot receive new attempts",
      );
      // Unknown / other organization's assessment or enrollment: not found.
      const bAssessment = await newAssessment({ program: PB, by: "ownerB" });
      await expect(
        att.recordAttempt(actor("coord"), ENR.l1, bAssessment.id, {
          scores: scoresFor(bAssessment, [1, 1, 1, 1]),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        att.recordAttempt(actor("coord"), ENR.lB, a.id, { scores: scoresFor(a, [1, 1, 1, 1]) }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        att.recordAttempt(actor("ownerB"), ENR.l1, a.id, { scores: scoresFor(a, [1, 1, 1, 1]) }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  // ------------------------------------------------------------------ voiding
  describe("voiding (managers only, reason required, history kept)", () => {
    it("void keeps the attempt and every score; audited without the reason", async () => {
      const a = await newAssessment();
      const t = await record("trainer", "l1", a, [8, 15, 14, 35], "Note");
      const v = await att.voidAttempt(actor("coord"), t.id, "  Recorded for the wrong learner  ");
      expect(v).toMatchObject({
        id: t.id,
        status: "voided",
        voidReason: "Recorded for the wrong learner",
        voidedBy: { id: U.coord.id, name: U.coord.name },
        // Original result preserved.
        totalPoints: 72,
        possiblePoints: 100,
        scorePercent: 72,
        passed: true,
        note: "Note",
        recordedBy: { id: U.trainer.id, name: U.trainer.name },
      });
      expect(v.voidedAt).toBeInstanceOf(Date);
      expect(v.scores.map((s) => s.points)).toEqual([8, 15, 14, 35]);
      const ev = await attemptAudits(t.id);
      expect(ev.map((e) => e.action)).toEqual([
        "assessment.attempt_recorded",
        "assessment.attempt_voided",
      ]);
      expect(ev[1]).toMatchObject({
        actor_user_id: U.coord.id,
        details: {
          attemptId: t.id,
          assessmentId: a.id,
          enrollmentId: ENR.l1,
          learnerUserId: U.l1.id,
          attemptNumber: 1,
        },
      });
      expect(JSON.stringify(ev)).not.toContain("wrong learner");
    });

    it("refused: empty/blank reason, voiding twice, assessors and learners, other organizations", async () => {
      const a = await newAssessment({ maxAttempts: 5 });
      const t = await record("coord", "l2", a, [1, 1, 1, 1]);
      for (const reason of ["", "   ", "\n\t"]) {
        expect(await rawError(att.voidAttempt(actor("coord"), t.id, reason)), reason).toBe(
          "A reason is required to void an attempt",
        );
      }
      await asApp("coord", async (db) => {
        expect((await attempt(db, voidSql, [A.id, t.id, null]))?.message).toBe(
          "A reason is required to void an attempt",
        );
      });
      for (const who of ["trainer", "assessor2", "l2"] as const) {
        await expect(att.voidAttempt(actor(who), t.id, "x"), who).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "Only coordinators, admins and owners can void attempts.",
        });
        await asApp(who, async (db) => {
          expect((await db.query(voidSql, [A.id, t.id, "x"])).rows[0].id, who).toBeNull();
        });
      }
      await asApp("ownerB", async (db) => {
        for (const org of [A.id, B.id]) {
          expect((await db.query(voidSql, [org, t.id, "x"])).rows[0].id).toBeNull();
        }
      });
      await expect(att.voidAttempt(actor("ownerB"), t.id, "x")).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await att.voidAttempt(actor("owner"), t.id, "Duplicate entry");
      expect(await rawError(att.voidAttempt(actor("admin"), t.id, "Again"))).toBe(
        "This attempt has already been voided",
      );
      // Still voided by the owner with the original reason.
      expect(
        (
          await q(
            "SELECT status, void_reason, voided_by_user_id FROM assessment_attempts WHERE id = $1",
            [t.id],
          )
        ).rows[0],
      ).toEqual({
        status: "voided",
        void_reason: "Duplicate entry",
        voided_by_user_id: U.owner.id,
      });
    });

    it("guards: recorded attempts and scores never change; voided ones cannot be un-voided; rows never deleted by the app", async () => {
      const a = await newAssessment();
      const t = await record("coord", "l1", a, [1, 1, 1, 1]);
      await asSuper("coord", async (db) => {
        for (const sql of [
          "UPDATE assessment_attempts SET total_points = 100 WHERE id = $1",
          "UPDATE assessment_attempts SET note = 'changed' WHERE id = $1",
          "UPDATE assessment_attempts SET pass_mark = 1 WHERE id = $1",
        ]) {
          expect((await attempt(db, sql, [t.id]))?.message, sql).toBe(
            "Recorded attempts cannot be changed",
          );
        }
        expect(
          (
            await attempt(
              db,
              "UPDATE assessment_attempt_scores SET points = 1 WHERE attempt_id = $1",
              [t.id],
            )
          )?.message,
        ).toBe("Recorded attempts cannot be changed");
        expect(
          (
            await attempt(
              db,
              "UPDATE assessment_attempts SET status = 'voided', void_reason = '  ' WHERE id = $1",
              [t.id],
            )
          )?.message,
        ).toBe("A reason is required to void an attempt");
        expect(
          (
            await attempt(
              db,
              "INSERT INTO assessment_attempts (organization_id, assessment_id, enrollment_id, learner_user_id, attempt_number, total_points, possible_points, pass_mark, status) VALUES ($1,$2,$3,$4,9,1,100,70,'voided')",
              [A.id, a.id, ENR.l1, U.l1.id],
            )
          )?.message,
        ).toBe("A new attempt must be recorded");
        // Adding a score to an existing attempt with the wrong maximum is refused.
        expect(
          (
            await attempt(
              db,
              "INSERT INTO assessment_attempt_scores (organization_id, assessment_id, attempt_id, criterion_id, points, max_points) VALUES ($1,$2,$3,$4,1,999)",
              [A.id, a.id, t.id, a.criteria[0].id],
            )
          )?.message,
        ).toBe("Points must be whole numbers from 0 to the criterion maximum");
        // Scores of a VOIDED attempt cannot be added either (checked below after voiding).
      });
      // An assessor (not a manager) cannot void directly either.
      await asSuper("trainer", async (db) => {
        expect(
          (
            await attempt(
              db,
              "UPDATE assessment_attempts SET status = 'voided', void_reason = 'x' WHERE id = $1",
              [t.id],
            )
          )?.message,
        ).toBe("Only coordinators, admins and owners can void attempts");
      });
      await att.voidAttempt(actor("coord"), t.id, "Mistake");
      await asSuper("coord", async (db) => {
        expect(
          (
            await attempt(
              db,
              "UPDATE assessment_attempts SET status = 'recorded', void_reason = NULL, voided_at = NULL, voided_by_user_id = NULL WHERE id = $1",
              [t.id],
            )
          )?.message,
        ).toBe("This attempt has already been voided");
        expect(
          (
            await attempt(
              db,
              "INSERT INTO assessment_attempt_scores (organization_id, assessment_id, attempt_id, criterion_id, points, max_points) VALUES ($1,$2,$3,$4,1,10)",
              [A.id, a.id, t.id, a.criteria[0].id],
            )
          )?.message,
        ).toBe("Recorded attempts cannot be changed");
      });
    });

    it("cleanup still works: deleting an assessment (or organization) removes its attempts and scores", async () => {
      const a = await newAssessment();
      const t = await record("coord", "l1", a, [1, 1, 1, 1]);
      await q("DELETE FROM assessments WHERE id = $1", [a.id]);
      expect((await q("SELECT 1 FROM assessment_attempts WHERE id = $1", [t.id])).rowCount).toBe(0);
      expect(
        (await q("SELECT 1 FROM assessment_attempt_scores WHERE attempt_id = $1", [t.id])).rowCount,
      ).toBe(0);
      expect(
        (await q("SELECT 1 FROM assessment_criteria WHERE assessment_id = $1", [a.id])).rowCount,
      ).toBe(0);
    });
  });

  // ------------------------------------------------------------------- freeze
  describe("criteria and pass mark freeze after the first attempt", () => {
    it("pass mark and criteria locked (functions and direct writes); title and max attempts still editable", async () => {
      const a = await newAssessment();
      await record("coord", "l1", a, [1, 1, 1, 1]);
      expect(await rawError(svc.updateAssessment(actor("coord"), a.id, { passMark: 50 }))).toBe(
        "The pass mark cannot change after the first attempt",
      );
      expect(
        await rawError(
          svc.replaceAssessmentCriteria(actor("coord"), a.id, [{ name: "New", maxPoints: 10 }]),
        ),
      ).toBe("Criteria cannot change after the first attempt");
      // Other fields still change.
      expect(
        await svc.updateAssessment(actor("coord"), a.id, {
          title: `Renamed ${a.id}`,
          maxAttempts: 5,
        }),
      ).toMatchObject({ maxAttempts: 5, passMark: 70 });
      await asSuper("coord", async (db) => {
        expect(
          (await attempt(db, "UPDATE assessments SET pass_mark = 10 WHERE id = $1", [a.id]))
            ?.message,
        ).toBe("The pass mark cannot change after the first attempt");
        for (const sql of [
          "UPDATE assessment_criteria SET max_points = 1 WHERE assessment_id = $1",
          "UPDATE assessment_criteria SET name = 'x' || name WHERE assessment_id = $1",
          "DELETE FROM assessment_criteria WHERE assessment_id = $1",
        ]) {
          expect((await attempt(db, sql, [a.id]))?.message, sql).toBe(
            "Criteria cannot change after the first attempt",
          );
        }
        expect(
          (
            await attempt(
              db,
              "INSERT INTO assessment_criteria (organization_id, assessment_id, position, name, max_points) VALUES ($1,$2,9,'Late',1)",
              [A.id, a.id],
            )
          )?.message,
        ).toBe("Criteria cannot change after the first attempt");
      });
    });

    it("the freeze stays after the only attempt is voided", async () => {
      const a = await newAssessment();
      const t = await record("coord", "l1", a, [1, 1, 1, 1]);
      await att.voidAttempt(actor("coord"), t.id, "Mistake");
      expect(await rawError(svc.updateAssessment(actor("coord"), a.id, { passMark: 50 }))).toBe(
        "The pass mark cannot change after the first attempt",
      );
    });

    it("before any attempt the criteria and pass mark can still change", async () => {
      const a = await newAssessment();
      expect(await svc.updateAssessment(actor("coord"), a.id, { passMark: 60 })).toMatchObject({
        passMark: 60,
      });
      expect(
        (await svc.replaceAssessmentCriteria(actor("coord"), a.id, [{ name: "One", maxPoints: 5 }]))
          .possiblePoints,
      ).toBe(5);
    });

    it("archived assessments with attempts stay visible to staff with their history", async () => {
      const a = await newAssessment();
      await record("coord", "l2", a, [10, 20, 20, 50]);
      await svc.setAssessmentStatus(actor("coord"), a.id, "archived");
      const found = (await att.listEnrollmentAssessments(actor("coord"), ENR.l2)).find(
        (x) => x.id === a.id,
      );
      expect(found).toMatchObject({ status: "archived", attemptsUsed: 1, passed: true });
      expect(found!.criteria).toHaveLength(4);
    });
  });

  // ------------------------------------------------------------- learner visibility
  describe("learner visibility (app.my_assessment_attempts)", () => {
    it("own results with per-criterion points; never the note, void reason or recorder", async () => {
      const a = await newAssessment();
      const t1 = await record("trainer", "l1", a, [8, 15, 14, 35], "SECRET-NOTE-1");
      await att.voidAttempt(actor("coord"), t1.id, "SECRET-REASON-1");
      const t2 = await record("trainer", "l1", a, [10, 20, 20, 50], "SECRET-NOTE-2");
      const mine = (await att.listMyAttempts(actor("l1"), ENR.l1)).filter(
        (x) => x.assessmentId === a.id,
      );
      expect(mine.map((x) => [x.id, x.attemptNumber, x.status, x.scorePercent, x.passed])).toEqual([
        [t1.id, 1, "voided", 72, true],
        [t2.id, 2, "recorded", 100, true],
      ]);
      expect(mine[0].scores).toEqual([
        { name: "Hand preparation", points: 8, maxPoints: 10 },
        { name: "Correct handwashing technique", points: 15, maxPoints: 20 },
        { name: "Infection prevention", points: 14, maxPoints: 20 },
        { name: "Final evaluation", points: 35, maxPoints: 50 },
      ]);
      expect(mine[0].voidedAt).toBeInstanceOf(Date);
      expect(mine[0].assessmentTitle).toBe(a.title);
      const raw = await asApp("l1", (db) =>
        db.query("SELECT * FROM app.my_assessment_attempts($1, $2)", [A.id, ENR.l1]),
      );
      const text = JSON.stringify(raw.rows);
      for (const secret of ["SECRET-NOTE", "SECRET-REASON", U.trainer.id, U.coord.id]) {
        expect(text).not.toContain(secret);
      }
      expect(Object.keys(raw.rows[0]).sort()).toEqual(
        [
          "assessment_id",
          "assessment_title",
          "attempt_id",
          "attempt_number",
          "pass_mark",
          "passed",
          "possible_points",
          "recorded_at",
          "score_percent",
          "scores",
          "status",
          "total_points",
          "voided_at",
        ].sort(),
      );
    });

    it("only the learner's own enrollment: other learners, staff and other organizations see nothing", async () => {
      const a = await newAssessment();
      await record("coord", "l1", a, [1, 1, 1, 1]);
      for (const who of ["l2", "coord", "owner", "ownerB"] as const) {
        await asApp(who, async (db) => {
          expect(
            (await db.query("SELECT * FROM app.my_assessment_attempts($1, $2)", [A.id, ENR.l1]))
              .rows,
            who,
          ).toEqual([]);
        });
      }
      await expect(att.listMyAttempts(actor("l2"), ENR.l1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(att.listMyAttempts(actor("ownerB"), ENR.l1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      // Learners cannot use the staff view.
      await expect(att.listEnrollmentAssessments(actor("l1"), ENR.l1)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    });
  });

  // ------------------------------------------------------------- tenant isolation
  describe("tenant isolation", () => {
    it("organization B never sees, records or voids organization A's attempts; staff view is per-org", async () => {
      const a = await newAssessment();
      const t = await record("coord", "l1", a, [1, 1, 1, 1]);
      await asApp("ownerB", async (db) => {
        expect(
          (await db.query("SELECT id FROM assessment_attempts")).rows.map((r) => r.id),
        ).not.toContain(t.id);
        expect(
          (await db.query("SELECT app.can_record_assessment($1, $2) AS ok", [A.id, ENR.l1])).rows[0]
            .ok,
        ).toBe(false);
        expect(
          (await db.query("SELECT app.can_record_assessment($1, $2) AS ok", [B.id, ENR.l1])).rows[0]
            .ok,
        ).toBe(false);
      });
      await expect(att.listEnrollmentAssessments(actor("ownerB"), ENR.l1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      // Organization B records its own learner fine, with its own audit.
      const bA = await newAssessment({ program: PB, by: "ownerB" });
      const bt = await att.recordAttempt(actor("ownerB"), ENR.lB, bA.id, {
        scores: scoresFor(bA, [10, 20, 20, 50]),
      });
      const ev = await q("SELECT organization_id FROM audit_events WHERE target_id = $1", [bt.id]);
      expect(ev.rows).toEqual([{ organization_id: B.id }]);
      await asApp("coord", async (db) => {
        expect(
          (await db.query("SELECT 1 FROM assessment_attempts WHERE id = $1", [bt.id])).rowCount,
        ).toBe(0);
      });
    });

    it("composite keys: an attempt cannot point at another organization's enrollment or assessment", async () => {
      const bA = await newAssessment({ program: PB, by: "ownerB" });
      await asSuper("coord", async (db) => {
        const e = await attempt(
          db,
          `INSERT INTO assessment_attempts (organization_id, assessment_id, enrollment_id,
             learner_user_id, attempt_number, total_points, possible_points, pass_mark)
           VALUES ($1,$2,$3,$4,1,1,100,70)`,
          [A.id, bA.id, ENR.l1, U.l1.id],
        );
        expect(e).toBeTruthy();
      });
    });
  });

  // ------------------------------------------------------------- audit integrity
  describe("audit integrity", () => {
    it("exactly one event per write, in the attempt's organization; failures leave no event", async () => {
      const a = await newAssessment({ maxAttempts: 1 });
      const before = (
        await q("SELECT count(*)::int AS n FROM audit_events WHERE organization_id = $1", [A.id])
      ).rows[0].n;
      const t = await record("coord", "l2", a, [1, 1, 1, 1]);
      await rawError(record("coord", "l2", a, [1, 1, 1, 1])); // limit
      await rawError(record("coord", "l1", a, [11, 1, 1, 1])); // bad points
      await rawError(att.voidAttempt(actor("coord"), t.id, " ")); // no reason
      await att.voidAttempt(actor("coord"), t.id, "Mistake");
      const after = await q(
        "SELECT action, organization_id FROM audit_events WHERE organization_id = $1 ORDER BY created_at, id OFFSET $2",
        [A.id, before],
      );
      expect(after.rows.map((r) => r.action)).toEqual([
        "assessment.attempt_recorded",
        "assessment.attempt_voided",
      ]);
      // The app role cannot change or delete audit events.
      await asApp("owner", async (db) => {
        expect(
          (await attempt(db, "DELETE FROM audit_events WHERE target_id = $1", [t.id]))?.code,
        ).toBe("42501");
      });
    });
  });

  // ------------------------------------------------------------------------- API
  describe("API", () => {
    it("record 201, staff list 200, void 200, learner list 200; database numbers only", async () => {
      const a = await newAssessment();
      const res = await api(
        "record",
        "POST",
        "trainer",
        { enrollmentId: ENR.l1, assessmentId: a.id },
        { scores: scoresFor(a, [8, 15, 14, 35]), note: "API note" },
      );
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ totalPoints: 72, scorePercent: 72, passed: true });
      const id = res.body.data.id as string;
      const list = await api("staff", "GET", "assessor2", { enrollmentId: ENR.l1 });
      expect(list.status).toBe(200);
      expect(list.body.data.find((x: { id: string }) => x.id === a.id).attempts[0].note).toBe(
        "API note",
      );
      const v = await api("void", "POST", "admin", { attemptId: id }, { reason: "Wrong form" });
      expect(v.status).toBe(200);
      expect(v.body.data.status).toBe("voided");
      const mine = await api("mine", "GET", "l1", { enrollmentId: ENR.l1 });
      expect(mine.status).toBe(200);
      const own = mine.body.data.find((x: { id: string }) => x.id === id);
      expect(own).toMatchObject({ status: "voided", totalPoints: 72 });
      expect(JSON.stringify(mine.body)).not.toContain("API note");
      expect(JSON.stringify(mine.body)).not.toContain("Wrong form");
    });

    it("400 for client-sent totals or bad input, 403 for the wrong role, 404 for other orgs, 409/422 for rules", async () => {
      const a = await newAssessment({ maxAttempts: 1 });
      const params = { enrollmentId: ENR.l2, assessmentId: a.id };
      const scores = scoresFor(a, [1, 1, 1, 1]);
      for (const body of [
        { scores, passed: true },
        { scores, totalPoints: 100 },
        { scores, scorePercent: 100 },
        { scores: scores.map((s) => ({ ...s, points: "1" })) },
        { scores: [] },
        {},
      ]) {
        expect(
          (await api("record", "POST", "coord", params, body)).status,
          JSON.stringify(body).slice(0, 60),
        ).toBe(400);
      }
      expect((await api("record", "POST", "l1", params, { scores })).status).toBe(403);
      expect((await api("record", "POST", "assessor2", params, { scores })).status).toBe(403);
      expect((await api("record", "POST", "ownerB", params, { scores })).status).toBe(404);
      expect((await api("record", "POST", "coord", params, { scores })).status).toBe(201);
      const limit = await api("record", "POST", "coord", params, { scores });
      expect(limit.status).toBe(422);
      expect(limit.body.error.message).toBe(
        "This learner has used all attempts for this assessment.",
      );
      const t = (await att.listEnrollmentAssessments(actor("coord"), ENR.l2)).find(
        (x) => x.id === a.id,
      )!.attempts[0];
      expect(
        (await api("void", "POST", "trainer", { attemptId: t.id }, { reason: "x" })).status,
      ).toBe(403);
      expect(
        (await api("void", "POST", "coord", { attemptId: t.id }, { reason: "  " })).status,
      ).toBe(400);
      expect(
        (await api("void", "POST", "ownerB", { attemptId: t.id }, { reason: "x" })).status,
      ).toBe(404);
      expect((await api("mine", "GET", "coord", { enrollmentId: ENR.l2 })).status).toBe(403);
      expect((await api("mine", "GET", "l1", { enrollmentId: ENR.l2 })).status).toBe(404);
      expect((await api("staff", "GET", "l2", { enrollmentId: ENR.l2 })).status).toBe(403);
    });
  });

  // ---------------------------------------------------------------- Server Actions
  describe("Server Actions", () => {
    it("record from the form (points:<criterionId> fields), void with a reason; refusals explained", async () => {
      const a = await newAssessment();
      const fd = new FormData();
      for (const [i, c] of a.criteria.entries())
        fd.set(`points:${c.id}`, String([8, 15, 14, 35][i]));
      fd.set("note", "Form note");
      as("trainer");
      expect(await actions.recordAttemptAction(A.slug, ENR.l1, a.id, idle, fd)).toEqual({
        status: "success",
        message: "Attempt 1 recorded: 72/100 (72%) - passed.",
      });
      as("assessor2");
      expect(await actions.recordAttemptAction(A.slug, ENR.l1, a.id, idle, fd)).toMatchObject({
        status: "error",
        message:
          "Only trainers of this learner's cohort, coordinators, admins and owners can record attempts.",
      });
      as("l2");
      expect(await actions.recordAttemptAction(A.slug, ENR.l1, a.id, idle, fd)).toEqual({
        status: "error",
        message: "You do not have permission to record assessment attempts.",
      });
      as("coord");
      const bad = new FormData();
      bad.set(`points:${a.criteria[0].id}`, "abc");
      expect(await actions.recordAttemptAction(A.slug, ENR.l1, a.id, idle, bad)).toMatchObject({
        status: "error",
      });
      const t = (await att.listEnrollmentAssessments(actor("coord"), ENR.l1)).find(
        (x) => x.id === a.id,
      )!.attempts[0];
      const noReason = new FormData();
      noReason.set("reason", "  ");
      expect(await actions.voidAttemptAction(A.slug, t.id, idle, noReason)).toMatchObject({
        status: "error",
      });
      const reason = new FormData();
      reason.set("reason", "Wrong learner");
      as("trainer");
      expect(await actions.voidAttemptAction(A.slug, t.id, idle, reason)).toEqual({
        status: "error",
        message: "Only coordinators, admins and owners can void attempts.",
      });
      as("coord");
      expect(await actions.voidAttemptAction(A.slug, t.id, idle, reason)).toEqual({
        status: "success",
        message: "Attempt 1 voided. It stays in the history and no longer counts.",
      });
    });
  });
});
