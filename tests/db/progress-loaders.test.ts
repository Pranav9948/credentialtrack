import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 8.4 progress loaders against the real test database, as the restricted app role. All
 * data is created through the real services (log/review hours, record/revoke completions,
 * complete/withdraw enrollments). Expected numbers are calculated by hand below.
 *
 * Program P requirements (active): min 10 h (600 min), course C1, module M1 (of C1).
 * A removed requirement (course C2, status archived) must be ignored.
 *
 *   E1 learner1 active    approved 300 (+120 pending, +200 rejected)  C1 active, M1 revoked
 *        items 0.5 + 1 + 0 = 1.5 / 3 -> 50%   met 1 of 3
 *   E2 learner2 active    approved 720                                C1, M1 active
 *        1 + 1 + 1 -> 100%, complete
 *   E3 learner3 completed approved 0                                  -
 *        0%
 *   E4 learner4 withdrawn approved 600                                C1 active
 *        1 + 1 + 0 = 2 / 3 -> 66%
 *   Summary: active 2, completed 1, withdrawn 1, average floor((50 + 100) / 2) = 75,
 *            all met 1 (E2), approved 300 + 720 + 0 = 1020 (withdrawn excluded), pending 120.
 *
 * Program P0 has NO requirements: cohort K0, learner0 with 120 approved minutes.
 */
describe.skipIf(!hasTestDatabase)("progress loaders (real database)", () => {
  let loaders: typeof import("@/server/training/progress");
  let calc: typeof import("@/server/training/progress-calc");
  let hours: typeof import("@/server/training/hours");
  let completionsSvc: typeof import("@/server/training/completions");
  let enrollmentsSvc: typeof import("@/server/training/enrollments");
  let context: typeof import("@/server/db/context");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const id = () => randomUUID();
  const mk = (label: string) => ({
    id: id(),
    sub: `t84-${run}-${label}`,
    email: `${label}.${run}@t84.example`,
    name: `T84 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessorB: mk("assessorb"), // no trainer assignment: still sees progress (decision D)
    learner0: mk("learner0"),
    learner1: mk("learner1"),
    learner2: mk("learner2"),
    learner3: mk("learner3"),
    learner4: mk("learner4"),
    ownerB: mk("ownerb"),
  };
  type Key = keyof typeof U;
  const A = { id: id(), slug: `t84-${run}-a` };
  const B = { id: id(), slug: `t84-${run}-b` };
  const P = id();
  const P0 = id();
  const PB = id();
  const C1 = id();
  const C2 = id();
  const M1 = id();
  const K = id();
  const K0 = id();
  const KB = id();
  const [E0, E1, E2, E3, E4] = [id(), id(), id(), id(), id()];
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);

  async function actor(u: Key, slug = A.slug) {
    const session = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
    const r = await access.evaluateOrgAccess(session, slug, "org:view");
    if (r.status !== "ok") throw new Error(`no access: ${r.status}`);
    return { user: r.user, org: r.org, role: r.role };
  }
  const yesterday = () => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    loaders = await import("@/server/training/progress");
    calc = await import("@/server/training/progress-calc");
    hours = await import("@/server/training/hours");
    completionsSvc = await import("@/server/training/completions");
    enrollmentsSvc = await import("@/server/training/enrollments");
    context = await import("@/server/db/context");
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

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
       VALUES ($1, $2, 'T84 A', $3), ($4, $5, 'T84 B', $6)`,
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
    await member(A.id, U.assessorB.id, "assessor");
    for (const l of ["learner0", "learner1", "learner2", "learner3", "learner4"] as const) {
      await member(A.id, U[l].id, "learner");
    }
    await member(B.id, U.ownerB.id, "owner");

    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1, $2, 'P'), ($3, $2, 'P0'), ($4, $5, 'PB')",
      [P, A.id, P0, PB, B.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position) VALUES
         ($1, $3, $4, 'Theory', 0), ($2, $3, $4, 'Practical', 1)`,
      [C1, C2, A.id, P],
    );
    await q(
      "INSERT INTO modules (id, organization_id, course_id, name, position) VALUES ($1, $2, $3, 'Safety', 0)",
      [M1, A.id, C1],
    );
    await q(
      `INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes, course_id, module_id) VALUES
         ($1, $2, 'min_hours', 600, NULL, NULL),
         ($1, $2, 'course', NULL, $3, NULL),
         ($1, $2, 'module', NULL, $3, $4),
         ($1, $2, 'course', NULL, $5, NULL)`,
      [A.id, P, C1, M1, C2],
    );
    // The C2 requirement was removed: it must not count.
    await q(
      "UPDATE credential_requirements SET status = 'archived' WHERE course_id = $1 AND kind = 'course'",
      [C2],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1, $4, $5, 'K', current_date - 60, current_date + 60, 'active'),
         ($2, $4, $6, 'K0', current_date - 60, current_date + 60, 'active'),
         ($3, $7, $8, 'KB', current_date - 60, current_date + 60, 'active')`,
      [K, K0, KB, A.id, P, P0, B.id, PB],
    );
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    await q(
      `INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES
         ($1, $6, $8, $9), ($2, $6, $7, $10), ($3, $6, $7, $11), ($4, $6, $7, $12), ($5, $6, $7, $13)`,
      [
        E0,
        E1,
        E2,
        E3,
        E4,
        A.id,
        K,
        K0,
        U.learner0.id,
        U.learner1.id,
        U.learner2.id,
        U.learner3.id,
        U.learner4.id,
      ],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    // Hours, through the real services: learners log, the coordinator reviews.
    const staff = await actor("coord");
    const log = async (u: Key, enrollment: string, minutes: number) =>
      (
        await hours.logHours(await actor(u), enrollment, {
          activityDate: yesterday(),
          minutes,
          description: "Training",
        })
      ).id;
    for (const [u, e, approved] of [
      ["learner0", E0, 120],
      ["learner1", E1, 300],
      ["learner2", E2, 720],
      ["learner4", E4, 600],
    ] as const) {
      await hours.reviewHours(staff, await log(u, e, approved), "approved", null);
    }
    await log("learner1", E1, 120); // pending
    await hours.reviewHours(staff, await log("learner1", E1, 200), "rejected", "No evidence"); // rejected

    // Completions.
    const rec = (e: string, input: Parameters<typeof completionsSvc.recordCompletion>[2]) =>
      completionsSvc.recordCompletion(staff, e, input);
    await rec(E1, { kind: "course", courseId: C1 });
    const m1 = await rec(E1, { kind: "module", moduleId: M1 });
    await completionsSvc.revokeCompletion(staff, m1.id);
    await rec(E2, { kind: "course", courseId: C1 });
    await rec(E2, { kind: "module", moduleId: M1 });
    await rec(E4, { kind: "course", courseId: C1 });

    // Final enrollment statuses.
    await enrollmentsSvc.completeEnrollment(staff, E3);
    await enrollmentsSvc.withdrawEnrollment(staff, E4, { note: null });
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t84-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  const byEnrollment = (p: Awaited<ReturnType<typeof loaders.getCohortProgress>>, e: string) =>
    p.learners.find((l) => l.enrollmentId === e)!;

  // ----------------------------------------------------------------- cohort progress
  describe("getCohortProgress", () => {
    it("per learner: hand-calculated percentages, statuses and hours", async () => {
      const p = await loaders.getCohortProgress(await actor("coord"), K);
      expect(p.cohort).toMatchObject({ id: K, programId: P, name: "K", status: "active" });
      expect(p.learners.map((l) => l.enrollmentId).sort()).toEqual([E1, E2, E3, E4].sort());

      expect(byEnrollment(p, E1)).toMatchObject({
        status: "active",
        hours: { approvedMinutes: 300, pendingMinutes: 120 }, // rejected 200 never counts
        progress: { applicable: true, percent: 50, complete: false, metCount: 1, totalCount: 3 },
      });
      expect(byEnrollment(p, E1).progress.items.map((i) => [i.kind, i.score, i.met])).toEqual([
        ["min_hours", 0.5, false],
        ["course", 1, true],
        ["module", 0, false], // M1 completion was revoked
      ]);
      expect(byEnrollment(p, E2)).toMatchObject({
        status: "active",
        hours: { approvedMinutes: 720, pendingMinutes: 0 },
        progress: { percent: 100, complete: true },
      });
      expect(byEnrollment(p, E3)).toMatchObject({ status: "completed", progress: { percent: 0 } });
      expect(byEnrollment(p, E4)).toMatchObject({ status: "withdrawn", progress: { percent: 66 } });
      expect(byEnrollment(p, E1).learner).toMatchObject({
        id: U.learner1.id,
        name: U.learner1.name,
      });
    });

    it("summary: active-only average, completed and withdrawn counted separately", async () => {
      const p = await loaders.getCohortProgress(await actor("coord"), K);
      expect(p.summary).toEqual({
        activeLearners: 2,
        completedLearners: 1,
        withdrawnLearners: 1,
        requirementsConfigured: true,
        averagePercent: 75,
        allRequirementsMet: 1,
        approvedMinutes: 1020,
        pendingMinutes: 120,
      });
    });

    it("only ACTIVE requirements are listed and counted (the removed C2 requirement is ignored)", async () => {
      const p = await loaders.getCohortProgress(await actor("owner"), K);
      expect(
        p.requirements.map((r) => [
          r.kind,
          r.course?.name ?? null,
          r.module?.name ?? null,
          r.minMinutes,
        ]),
      ).toEqual([
        ["min_hours", null, null, 600],
        ["course", "Theory", null, null],
        ["module", "Theory", "Safety", null],
      ]);
    });

    it("a program without requirements: not applicable, no average, hours still totalled", async () => {
      const p = await loaders.getCohortProgress(await actor("coord"), K0);
      expect(p.requirements).toEqual([]);
      expect(p.learners).toHaveLength(1);
      expect(p.learners[0].progress).toMatchObject({
        applicable: false,
        percent: null,
        complete: false,
      });
      expect(p.summary).toMatchObject({
        activeLearners: 1,
        requirementsConfigured: false,
        averagePercent: null,
        allRequirementsMet: null,
        approvedMinutes: 120,
      });
    });

    it("returns the database time of the snapshot", async () => {
      const before = Date.now();
      const p = await loaders.getCohortProgress(await actor("coord"), K);
      expect(p.asOf).toBeInstanceOf(Date);
      expect(Math.abs(p.asOf.getTime() - before)).toBeLessThan(60_000);
    });
  });

  // ------------------------------------------------------------- enrollment progress
  describe("getEnrollmentProgress", () => {
    it("one learner with item details and the full completion history (revoked included)", async () => {
      const p = await loaders.getEnrollmentProgress(await actor("coord"), E1);
      expect(p.cohort.id).toBe(K);
      expect(p.enrollment).toMatchObject({
        enrollmentId: E1,
        status: "active",
        hours: { approvedMinutes: 300, pendingMinutes: 120 },
        progress: { percent: 50 },
      });
      expect(p.completions.map((c) => [c.kind, c.courseId, c.moduleId, c.status])).toEqual([
        ["course", C1, null, "active"],
        ["module", C1, M1, "revoked"],
      ]);
      expect(p.completions[1].revokedByUserId).toBe(U.coord.id);
    });

    it("withdrawn and completed enrollments can still be viewed", async () => {
      expect(
        (await loaders.getEnrollmentProgress(await actor("owner"), E4)).enrollment,
      ).toMatchObject({
        status: "withdrawn",
        progress: { percent: 66 },
      });
      expect(
        (await loaders.getEnrollmentProgress(await actor("owner"), E3)).enrollment.status,
      ).toBe("completed");
    });
  });

  // ---------------------------------------------------------------- authorization
  describe("authorization and isolation", () => {
    it("an assessor without a trainer assignment can VIEW progress (decision D)", async () => {
      const p = await loaders.getCohortProgress(await actor("assessorB"), K);
      expect(p.summary.activeLearners).toBe(2);
      await expect(
        loaders.getEnrollmentProgress(await actor("assessorB"), E2),
      ).resolves.toBeTruthy();
    });

    it("learners cannot use the staff loaders - not even for their own enrollment", async () => {
      const learner = await actor("learner1");
      await expect(loaders.getCohortProgress(learner, K)).rejects.toThrow(
        "You do not have permission to view cohort progress.",
      );
      await expect(loaders.getEnrollmentProgress(learner, E1)).rejects.toThrow(
        "You do not have permission to view cohort progress.",
      );
    });

    it("another organization: not found (same as an unknown id)", async () => {
      const other = await actor("ownerB", B.slug);
      await expect(loaders.getCohortProgress(other, K)).rejects.toThrow("Cohort not found.");
      await expect(loaders.getEnrollmentProgress(other, E1)).rejects.toThrow(
        "Enrollment not found.",
      );
      await expect(loaders.getCohortProgress(other, KB)).resolves.toMatchObject({ learners: [] });
    });

    it("unknown and malformed ids: not found", async () => {
      const coord = await actor("coord");
      await expect(loaders.getCohortProgress(coord, randomUUID())).rejects.toThrow(
        "Cohort not found.",
      );
      await expect(loaders.getCohortProgress(coord, "not-a-uuid")).rejects.toThrow(
        "Cohort not found.",
      );
      await expect(loaders.getEnrollmentProgress(coord, "x")).rejects.toThrow(
        "Enrollment not found.",
      );
    });
  });

  // --------------------------------------------------------- consistency with calculator
  it("loader output equals the pure calculator on data read independently (superuser)", async () => {
    const p = await loaders.getCohortProgress(await actor("coord"), K);
    const reqs = (
      await q(
        `SELECT id, kind, min_minutes, course_id, module_id FROM credential_requirements
          WHERE program_id = $1 AND status = 'active'`,
        [P],
      )
    ).rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      minMinutes: r.min_minutes,
      course: r.course_id ? { id: r.course_id } : null,
      module: r.module_id ? { id: r.module_id } : null,
    }));
    for (const learner of p.learners) {
      const h = (
        await q(
          `SELECT coalesce(sum(minutes) FILTER (WHERE status = 'approved'), 0)::int AS a
             FROM hour_entries WHERE enrollment_id = $1`,
          [learner.enrollmentId],
        )
      ).rows[0].a;
      const done = (
        await q(
          "SELECT kind, course_id, module_id, status FROM completions WHERE enrollment_id = $1",
          [learner.enrollmentId],
        )
      ).rows.map((r) => ({
        kind: r.kind,
        courseId: r.course_id,
        moduleId: r.module_id,
        status: r.status,
      }));
      // The independent query has no ORDER BY (row order is not defined), so compare the items
      // by requirement id; the loader's display order is covered by the other tests.
      const byId = (p: ReturnType<typeof calc.calculateProgress>) => ({
        ...p,
        items: [...p.items].sort((a, b) => a.requirementId.localeCompare(b.requirementId)),
      });
      expect(byId(learner.progress)).toEqual(byId(calc.calculateProgress(reqs, h, done)));
    }
  });

  it("the transaction helper really runs REPEATABLE READ, READ ONLY when asked (default unchanged)", async () => {
    const show = (options?: Parameters<typeof context.withDbContext>[2]) =>
      context.withDbContext(
        { userId: U.coord.id, organizationId: A.id },
        async (tx) => {
          const r = await tx.execute<{ iso: string; ro: string }>(
            sql`SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro`,
          );
          return r.rows[0];
        },
        options,
      );
    expect(await show({ isolationLevel: "repeatable read", accessMode: "read only" })).toEqual({
      iso: "repeatable read",
      ro: "on",
    });
    expect(await show()).toEqual({ iso: "read committed", ro: "off" });
  });
});
