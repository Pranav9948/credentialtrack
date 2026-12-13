import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertLegacyHours } from "./legacy-hours";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 8.4: a learner's own progress - app.my_progress_requirements (drizzle/0016) and
 * getMyProgress - against the real test database, as the restricted app role.
 *
 * Program P (active requirements): course C1, module M1 (of C1); removed requirements (course
 * C2, and a 10 h minimum archived by Stage 12.12) must be ignored. Program P0: no requirements.
 * Hours logged before hours were removed (old approved entries are kept in the database) are
 * neither shown nor counted. C1 is a PRACTICAL course (completed by hand, drizzle/0043).
 *   E1  learner1 in K (P)   old approved hours; C1 active, M1 revoked -> 1+0 = 50%
 *   E1b learner1 in K0 (P0) old approved hours -> not applicable
 *   E2  learner2 in K (P)   C1, M1 -> 100%
 *   E5  learnerX in K, from an EARLIER membership (removed, then re-invited) -> not available
 */
describe.skipIf(!hasTestDatabase)("learner's own progress (real database)", () => {
  let loaders: typeof import("@/server/training/progress");
  let calc: typeof import("@/server/training/progress-calc");
  let completionsSvc: typeof import("@/server/training/completions");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const id = () => randomUUID();
  const mk = (label: string) => ({
    id: id(),
    sub: `t84m-${run}-${label}`,
    email: `${label}.${run}@t84m.example`,
    name: `T84m ${label}`,
  });
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    learner1: mk("learner1"),
    learner2: mk("learner2"),
    learnerX: mk("learnerx"),
    ownerB: mk("ownerb"),
    learnerB: mk("learnerb"),
  };
  type Key = keyof typeof U;
  const A = { id: id(), slug: `t84m-${run}-a` };
  const B = { id: id(), slug: `t84m-${run}-b` };
  const [P, P0, PB, C1, C2, M1, K, K0, KB] = Array.from({ length: 9 }, id);
  const [E1, E1b, E2, E5, EB] = Array.from({ length: 5 }, id);
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);

  async function actor(u: Key, slug = A.slug) {
    const session = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
    const r = await access.evaluateOrgAccess(session, slug, "org:view");
    if (r.status !== "ok") throw new Error(`no access: ${r.status}`);
    return { user: r.user, org: r.org, role: r.role };
  }
  /** The function, called directly as the app role by user u in organization org. */
  async function fnRows(u: Key, org: string, enrollment: string) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U[u].id, org],
      );
      return (
        await db.query("SELECT * FROM app.my_progress_requirements($1, $2)", [org, enrollment])
      ).rows;
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  const yesterday = () => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  };
  const ctx = (user: string, org: string) =>
    q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      user,
      org,
    ]);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    loaders = await import("@/server/training/progress");
    calc = await import("@/server/training/progress-calc");
    completionsSvc = await import("@/server/training/completions");
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 2 });

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1, $2, $3, $4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id)
       VALUES ($1, $2, 'T84m A', $3), ($4, $5, 'T84m B', $6)`,
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.ownerB.id],
    );
    const member = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)", [
        org,
        user,
        role,
      ]);
    await member(A.id, U.owner.id, "owner");
    await member(A.id, U.coord.id, "coordinator");
    await member(A.id, U.assessor.id, "assessor");
    await member(A.id, U.learner1.id, "learner");
    await member(A.id, U.learner2.id, "learner");
    await member(A.id, U.learnerX.id, "learner");
    await member(B.id, U.ownerB.id, "owner");
    await member(B.id, U.learnerB.id, "learner");

    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1, $2, 'P'), ($3, $2, 'P0'), ($4, $5, 'PB')",
      [P, A.id, P0, PB, B.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position, is_practical) VALUES
         ($1, $3, $4, 'Theory', 0, true), ($2, $3, $4, 'Practical', 1, true)`,
      [C1, C2, A.id, P],
    );
    await q(
      "INSERT INTO modules (id, organization_id, course_id, name, position) VALUES ($1, $2, $3, 'Safety', 0)",
      [M1, A.id, C1],
    );
    await q(
      `INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes, course_id, module_id) VALUES
         ($1, $2, 'course', NULL, $3, NULL),
         ($1, $2, 'module', NULL, $3, $4), ($1, $2, 'course', NULL, $5, NULL)`,
      [A.id, P, C1, M1, C2],
    );
    // A 10 h minimum, archived by migration 0042 (Stage 12.12): it must not count.
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(
      "INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes, status) VALUES ($1, $2, 'min_hours', 600, 'archived')",
      [A.id, P],
    );
    await q("COMMIT");
    await q(
      "UPDATE credential_requirements SET status = 'archived' WHERE kind = 'course' AND course_id = $1",
      [C2],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1, $4, $5, 'K', current_date - 60, current_date + 60, 'active'),
         ($2, $4, $6, 'K0', current_date - 60, current_date + 60, 'active'),
         ($3, $7, $8, 'KB', current_date - 60, current_date + 60, 'active')`,
      [K, K0, KB, A.id, P, P0, B.id, PB],
    );
    await ctx(U.owner.id, A.id);
    await q(
      `INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES
         ($1, $5, $6, $8), ($2, $5, $7, $8), ($3, $5, $6, $9), ($4, $5, $6, $10)`,
      [E1, E1b, E2, E5, A.id, K, K0, U.learner1.id, U.learner2.id, U.learnerX.id],
    );
    await ctx(U.ownerB.id, B.id);
    await q(
      "INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1, $2, $3, $4)",
      [EB, B.id, KB, U.learnerB.id],
    );

    const staff = await actor("coord");
    // Hours logged before they were removed (kept in the database as history only).
    const log = (u: Key, e: string, minutes: number, status?: "approved") =>
      insertLegacyHours(q, {
        orgId: A.id,
        enrollmentId: e,
        learnerId: U[u].id,
        activityDate: yesterday(),
        minutes,
        description: "Training",
        status,
      });
    await log("learner1", E1, 300, "approved");
    await log("learner1", E1, 60); // pending
    await log("learner1", E1b, 120, "approved");
    await log("learner2", E2, 720, "approved");
    await log("learnerX", E5, 600, "approved");
    await completionsSvc.recordCompletion(staff, E1, { kind: "course", courseId: C1 });
    const m1 = await completionsSvc.recordCompletion(staff, E1, { kind: "module", moduleId: M1 });
    await completionsSvc.revokeCompletion(staff, m1.id);
    await completionsSvc.recordCompletion(staff, E2, { kind: "course", courseId: C1 });
    await completionsSvc.recordCompletion(staff, E2, { kind: "module", moduleId: M1 });
    await completionsSvc.recordCompletion(staff, E5, { kind: "course", courseId: C1 });

    // learnerX is removed (E5 is withdrawn automatically) and later invited again:
    // E5 now belongs to an EARLIER membership.
    await ctx(U.owner.id, A.id);
    await q("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
      A.id,
      U.learnerX.id,
    ]);
    await q("SELECT pg_sleep(0.01)");
    await member(A.id, U.learnerX.id, "learner");
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t84m-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.getDb().$client.end();
  });

  // ------------------------------------------------- app.my_progress_requirements (0016)
  describe("app.my_progress_requirements", () => {
    it("the learner gets the ACTIVE requirements of their own enrollment, with names", async () => {
      const rows = await fnRows("learner1", A.id, E1);
      expect(rows.map((r) => [r.kind, r.course_name, r.module_name])).toEqual([
        ["course", "Theory", null],
        ["module", "Theory", "Safety"],
      ]); // the removed C2 requirement is not there
    });

    it("another learner's enrollment gives nothing", async () => {
      expect(await fnRows("learner1", A.id, E2)).toEqual([]);
      expect(await fnRows("learner2", A.id, E1)).toEqual([]);
    });

    it("staff get nothing from it (they use the staff loaders)", async () => {
      for (const u of ["owner", "coord", "assessor"] as const) {
        expect(await fnRows(u, A.id, E1)).toEqual([]);
      }
    });

    it("an enrollment of an earlier membership gives nothing", async () => {
      expect(await fnRows("learnerX", A.id, E5)).toEqual([]);
    });

    it("another organization gets nothing - own context, or naming A without being a member", async () => {
      expect(await fnRows("learnerB", B.id, E1)).toEqual([]);
      expect(await fnRows("learnerB", A.id, E1)).toEqual([]);
      expect(await fnRows("ownerB", A.id, E1)).toEqual([]);
    });

    it("the table policies were NOT widened: learners still cannot read requirements, courses or modules", async () => {
      const db = await appPool.connect();
      try {
        await db.query("BEGIN");
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U.learner1.id, A.id],
        );
        for (const table of ["credential_requirements", "courses", "modules"]) {
          expect((await db.query(`SELECT id FROM ${table}`)).rowCount, table).toBe(0);
        }
        // Training hours were removed (drizzle/0043): the app role cannot read old entries at all.
        await db.query("SAVEPOINT h");
        await expect(db.query("SELECT id FROM hour_entries")).rejects.toMatchObject({
          code: "42501",
        });
        await db.query("ROLLBACK TO SAVEPOINT h");
      } finally {
        await db.query("ROLLBACK").catch(() => {});
        db.release();
      }
    });
  });

  // --------------------------------------------------------------------- getMyProgress
  describe("getMyProgress", () => {
    it("learner1: both own enrollments, hand-calculated, nothing of anyone else", async () => {
      const mine = await loaders.getMyProgress(await actor("learner1"));
      expect(mine.asOf).toBeInstanceOf(Date);
      expect(mine.enrollments.map((e) => e.enrollmentId).sort()).toEqual([E1, E1b].sort());

      const e1 = mine.enrollments.find((e) => e.enrollmentId === E1)!;
      expect(e1).toMatchObject({
        status: "active",
        available: true,
        cohort: { id: K, name: "K" },
        program: { id: P, name: "P" },
        progress: { applicable: true, percent: 50, complete: false, metCount: 1, totalCount: 2 },
      });
      expect(e1).not.toHaveProperty("hours");
      expect(
        e1.requirements.map((r) => [r.kind, r.course?.name ?? null, r.module?.name ?? null]),
      ).toEqual([
        ["course", "Theory", null],
        ["module", "Theory", "Safety"],
      ]);
      expect(e1.completions.map((c) => [c.kind, c.status])).toEqual([
        ["course", "active"],
        ["module", "revoked"],
      ]);

      const e1b = mine.enrollments.find((e) => e.enrollmentId === E1b)!;
      expect(e1b).toMatchObject({
        available: true,
        requirements: [],
        progress: { applicable: false, percent: null, complete: false },
      });
    });

    it("learner2 sees only their own enrollment (100%, complete)", async () => {
      const mine = await loaders.getMyProgress(await actor("learner2"));
      expect(mine.enrollments).toHaveLength(1);
      expect(mine.enrollments[0]).toMatchObject({
        enrollmentId: E2,
        progress: { percent: 100, complete: true },
      });
    });

    it("an enrollment from an earlier membership is listed as not available (no details leak)", async () => {
      const mine = await loaders.getMyProgress(await actor("learnerX"));
      expect(mine.enrollments).toHaveLength(1);
      expect(mine.enrollments[0]).toMatchObject({
        enrollmentId: E5,
        status: "withdrawn",
        available: false,
        requirements: [],
        progress: null,
        completions: [],
      });
    });

    it("staff cannot use it (records:view-own is learners only)", async () => {
      for (const u of ["owner", "coord", "assessor"] as const) {
        await expect(loaders.getMyProgress(await actor(u))).rejects.toThrow(
          "Only learners can view their own training progress.",
        );
      }
    });

    it("another organization's learner sees only their own organization", async () => {
      const mine = await loaders.getMyProgress(await actor("learnerB", B.slug));
      expect(mine.enrollments.map((e) => e.enrollmentId)).toEqual([EB]);
      expect(mine.enrollments[0].progress).toMatchObject({ applicable: false }); // PB has no requirements
    });

    it("equals the pure calculator on data read independently (superuser)", async () => {
      const mine = await loaders.getMyProgress(await actor("learner1"));
      for (const e of mine.enrollments) {
        const program = (
          await q(
            "SELECT c.program_id FROM enrollments e JOIN cohorts c ON c.id = e.cohort_id WHERE e.id = $1",
            [e.enrollmentId],
          )
        ).rows[0].program_id;
        const reqs = (
          await q(
            `SELECT id, kind, course_id, module_id FROM credential_requirements
              WHERE program_id = $1 AND status = 'active'`,
            [program],
          )
        ).rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          course: r.course_id ? { id: r.course_id } : null,
          module: r.module_id ? { id: r.module_id } : null,
        }));
        const done = (
          await q(
            "SELECT kind, course_id, module_id, status FROM completions WHERE enrollment_id = $1",
            [e.enrollmentId],
          )
        ).rows.map((r) => ({
          kind: r.kind,
          courseId: r.course_id,
          moduleId: r.module_id,
          status: r.status,
        }));
        const sorted = (p: ReturnType<typeof calc.calculateProgress> | null) =>
          p && {
            ...p,
            items: [...p.items].sort((a, b) => a.requirementId.localeCompare(b.requirementId)),
          };
        expect(sorted(e.progress)).toEqual(sorted(calc.calculateProgress(reqs, done)));
      }
    });
  });
});
