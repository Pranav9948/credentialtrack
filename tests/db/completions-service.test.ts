import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 8.3: completion service + Server Actions against the real test database, as the
 * restricted app role, with the REAL permission decision (evaluateOrgAccess; only the session
 * cookie is replaced by `as(user)`), RLS, app.can_record_completion, the lock helper and guard.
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

describe.skipIf(!hasTestDatabase)("completion service and actions (real database)", () => {
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let service: typeof import("@/server/training/completions");
  let enrollmentsSvc: typeof import("@/server/training/enrollments");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const id = () => randomUUID();
  const mk = (label: string) => ({
    id: id(),
    sub: `t83-${run}-${label}`,
    email: `${label}.${run}@t83.example`,
    name: `T83 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    assessorA: mk("assessora"), // trainer of cohort K
    assessorB: mk("assessorb"), // no assignment
    learner1: mk("learner1"),
    learner2: mk("learner2"),
    learner3: mk("learner3"),
    ownerB: mk("ownerb"),
    learnerB: mk("learnerb"),
  };
  type Key = keyof typeof U;
  const A = { id: id(), slug: `t83-${run}-a` };
  const B = { id: id(), slug: `t83-${run}-b` };
  const P = id();
  const P2 = id();
  const PB = id();
  const C1 = id(); // course of P
  const C2 = id(); // course of P
  const CArch = id(); // course of P, archived
  const CX = id(); // course of P2
  const CB = id(); // course of PB
  const M1 = id(); // module of C1
  const MB = id(); // module of CB (org B)
  const K = id(); // cohort of P, assessorA trains it
  const K2 = id(); // cohort of P, no trainer
  const KB = id();
  const E1 = id(); // learner1 in K
  const E2 = id(); // learner2 in K
  const E3 = id(); // learner3 in K (used for concurrency with completing)
  const E4 = id(); // learner1 in K2
  const EB = id(); // learnerB in KB

  const idle = { status: "idle" as const };
  const fd = (fields: Record<string, string> = {}) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const as = (u: Key) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  async function actor(u: Key, slug = A.slug) {
    as(u);
    const r = await access.evaluateOrgAccess(currentSession, slug, "org:view");
    if (r.status !== "ok") throw new Error(`no access: ${r.status}`);
    return { user: r.user, org: r.org, role: r.role };
  }
  const withContext = (user: string, org: string) =>
    q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      user,
      org,
    ]);
  const clearContext = () =>
    q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  const rows = (enrollment: string) =>
    q(
      `SELECT id, kind, course_id, module_id, status, recorded_by_user_id, revoked_by_user_id,
              revoked_at, note FROM completions WHERE enrollment_id = $1 ORDER BY recorded_at`,
      [enrollment],
    ).then((r) => r.rows);
  const auditFor = (target: string) =>
    q(
      "SELECT action, actor_user_id, details FROM audit_events WHERE target_id = $1 ORDER BY created_at",
      [target],
    ).then((r) => r.rows);
  /** Removes every completion (fixtures for the next test), as the superuser. */
  const reset = () => q("DELETE FROM completions WHERE organization_id = ANY($1)", [[A.id, B.id]]);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    actions = await import("@/app/org/[slug]/_training/actions");
    service = await import("@/server/training/completions");
    enrollmentsSvc = await import("@/server/training/enrollments");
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
       VALUES ($1, $2, 'T83 A', $3), ($4, $5, 'T83 B', $6)`,
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.ownerB.id],
    );
    const member = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)", [
        org,
        user,
        role,
      ]);
    await member(A.id, U.owner.id, "owner");
    await member(A.id, U.admin.id, "admin");
    await member(A.id, U.coord.id, "coordinator");
    await member(A.id, U.assessorA.id, "assessor");
    await member(A.id, U.assessorB.id, "assessor");
    await member(A.id, U.learner1.id, "learner");
    await member(A.id, U.learner2.id, "learner");
    await member(A.id, U.learner3.id, "learner");
    await member(B.id, U.ownerB.id, "owner");
    await member(B.id, U.learnerB.id, "learner");
    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1, $2, 'P'), ($3, $2, 'P2'), ($4, $5, 'PB')",
      [P, A.id, P2, PB, B.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position, is_practical) VALUES
         ($1, $6, $7, 'Theory', 0, true), ($2, $6, $7, 'Practical', 1, true), ($3, $6, $7, 'Old', 2, true),
         ($4, $6, $8, 'Crane', 0, true), ($5, $9, $10, 'Beta', 0, true)`,
      [C1, C2, CArch, CX, CB, A.id, P, P2, B.id, PB],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position) VALUES
         ($1, $3, $4, 'Safety', 0), ($2, $5, $6, 'Beta module', 0)`,
      [M1, MB, A.id, C1, B.id, CB],
    );
    await q("UPDATE courses SET status = 'archived' WHERE id = $1", [CArch]);
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1, $4, $5, 'K', '2026-11-01', '2027-02-01', 'active'),
         ($2, $4, $5, 'K2', '2026-11-01', '2027-02-01', 'active'),
         ($3, $6, $7, 'KB', '2026-11-01', '2027-02-01', 'active')`,
      [K, K2, KB, A.id, P, B.id, PB],
    );
    // The enrollment guard requires an acting staff member (RLS context).
    await withContext(U.owner.id, A.id);
    await q(
      `INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES
         ($1, $5, $6, $8), ($2, $5, $6, $9), ($3, $5, $6, $10), ($4, $5, $7, $8)`,
      [E1, E2, E3, E4, A.id, K, K2, U.learner1.id, U.learner2.id, U.learner3.id],
    );
    await withContext(U.ownerB.id, B.id);
    await q(
      "INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1, $2, $3, $4)",
      [EB, B.id, KB, U.learnerB.id],
    );
    await clearContext();
    await q(
      "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
      [A.id, K, U.assessorA.id],
    );
  });

  afterAll(async () => {
    await clearContext();
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t83-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  const recordCourse = (u: Key, enrollment: string, course: string, slug = A.slug, note = "") => {
    as(u);
    return actions.recordCompletionAction(
      slug,
      enrollment,
      idle,
      fd({ kind: "course", courseId: course, note }),
    );
  };

  // ------------------------------------------------------------------ permissions
  describe("who may record", () => {
    it("owner, admin and coordinator record for any cohort of the organization", async () => {
      await reset();
      expect(await recordCourse("owner", E1, C1)).toEqual({
        status: "success",
        message: "Course marked as completed.",
      });
      expect(await recordCourse("admin", E2, C1)).toMatchObject({ status: "success" });
      expect(await recordCourse("coord", E4, C1)).toMatchObject({ status: "success" }); // K2: no trainer needed
      expect((await rows(E1))[0]).toMatchObject({
        status: "active",
        recorded_by_user_id: U.owner.id,
      });
    });

    it("an assessor records only in a cohort where they are an assigned trainer", async () => {
      await reset();
      expect(await recordCourse("assessorA", E1, C1)).toMatchObject({ status: "success" });
      expect(await recordCourse("assessorA", E4, C1)).toEqual({
        status: "error",
        message:
          "You can only record or revoke completions for cohorts where you are an assigned trainer.",
      });
      expect(await recordCourse("assessorB", E1, C2)).toMatchObject({
        status: "error",
        message:
          "You can only record or revoke completions for cohorts where you are an assigned trainer.",
      });
      expect(await rows(E4)).toEqual([]);
    });

    it("learners cannot record or revoke - not even for themselves", async () => {
      await reset();
      expect(await recordCourse("learner1", E1, C1)).toEqual({
        status: "error",
        message: "You do not have permission to record completions.",
      });
      const done = await service.recordCompletion(await actor("coord"), E1, {
        kind: "course",
        courseId: C1,
      });
      as("learner1");
      expect(await actions.revokeCompletionAction(A.slug, done.id)).toEqual({
        status: "error",
        message: "You do not have permission to revoke completions.",
      });
      expect((await rows(E1))[0].status).toBe("active");
    });
  });

  // ------------------------------------------------------------ cross-organization
  describe("cross-organization", () => {
    it("another organization's owner cannot reach A's enrollments or completions", async () => {
      await reset();
      const done = await service.recordCompletion(await actor("coord"), E1, {
        kind: "course",
        courseId: C1,
      });
      expect(await recordCourse("ownerB", E1, C1)).toMatchObject({
        message: "Organization not found.",
      });
      expect(await recordCourse("ownerB", E1, C1, B.slug)).toMatchObject({
        message: "Enrollment not found.",
      });
      as("ownerB");
      expect(await actions.revokeCompletionAction(B.slug, done.id)).toMatchObject({
        message: "Completion not found.",
      });
      // B's own enrollment with A's course / A's enrollment with B's module.
      expect(await recordCourse("ownerB", EB, C1, B.slug)).toMatchObject({
        message: "Course not found.",
      });
      as("coord");
      expect(
        await actions.recordCompletionAction(
          A.slug,
          E1,
          idle,
          fd({ kind: "module", moduleId: MB }),
        ),
      ).toMatchObject({ message: "Module not found." });
      expect((await rows(E1)).map((r) => r.status)).toEqual(["active"]);
    });
  });

  // ------------------------------------------------------------- recording rules
  describe("recording", () => {
    it("a module completion names only the module; its course comes from the database", async () => {
      await reset();
      as("coord");
      expect(
        await actions.recordCompletionAction(
          A.slug,
          E1,
          idle,
          fd({ kind: "module", moduleId: M1, note: "Practical test passed" }),
        ),
      ).toEqual({ status: "success", message: "Module marked as completed." });
      expect((await rows(E1))[0]).toMatchObject({
        kind: "module",
        course_id: C1,
        module_id: M1,
        note: "Practical test passed",
      });
    });

    it("a duplicate active completion is a friendly field error", async () => {
      await reset();
      await recordCourse("coord", E1, C1);
      expect(await recordCourse("owner", E1, C1)).toMatchObject({
        status: "error",
        fieldErrors: { courseId: "This course is already marked as completed for this learner." },
      });
      as("coord");
      await actions.recordCompletionAction(A.slug, E1, idle, fd({ kind: "module", moduleId: M1 }));
      expect(
        await actions.recordCompletionAction(
          A.slug,
          E1,
          idle,
          fd({ kind: "module", moduleId: M1 }),
        ),
      ).toMatchObject({
        fieldErrors: { moduleId: "This module is already marked as completed for this learner." },
      });
    });

    it("database rules come back as safe messages", async () => {
      await reset();
      expect(await recordCourse("coord", E1, CX)).toMatchObject({
        message: "This course is not part of the cohort's program.",
      });
      expect(await recordCourse("coord", E1, CArch)).toMatchObject({
        message: "Archived courses cannot be completed.",
      });
      expect(await recordCourse("coord", E1, randomUUID())).toMatchObject({
        message: "Course not found.",
      });
      expect(await rows(E1)).toEqual([]);
    });

    it("input validation: kind required, ids must be UUIDs, bound ids are checked", async () => {
      as("coord");
      expect(
        await actions.recordCompletionAction(A.slug, E1, idle, fd({ courseId: C1 })),
      ).toMatchObject({
        status: "error",
        message: "Choose a course or a module.",
      });
      expect(await recordCourse("coord", E1, "not-a-uuid")).toMatchObject({
        status: "error",
        fieldErrors: { courseId: "Invalid ID." },
      });
      as("coord");
      expect(
        await actions.recordCompletionAction(
          A.slug,
          "not-a-uuid",
          idle,
          fd({ kind: "course", courseId: C1 }),
        ),
      ).toEqual({
        status: "error",
        message: "Invalid request.",
      });
      // Extra fields the client might send (organizationId, learnerUserId, ...) are refused.
      expect(
        service.recordCompletionSchema.safeParse({
          kind: "course",
          courseId: C1,
          learnerUserId: U.learner2.id,
        }).success,
      ).toBe(false);
    });

    it("only active enrollments receive completions", async () => {
      await reset();
      await withContext(U.owner.id, A.id);
      await q("UPDATE enrollments SET status = 'completed' WHERE id = $1", [E4]);
      await clearContext();
      expect(await recordCourse("coord", E4, C1)).toMatchObject({
        message: "Completions can only be recorded for active enrollments.",
      });
    });
  });

  // ---------------------------------------------------------------- revocation
  describe("revocation", () => {
    it("revokes (kept as history with who and when); a new completion can then be recorded", async () => {
      await reset();
      await recordCourse("coord", E1, C1);
      const [first] = await rows(E1);
      as("assessorA"); // assigned trainer of K
      expect(await actions.revokeCompletionAction(A.slug, first.id)).toEqual({
        status: "success",
        message: "Completion revoked.",
      });
      expect(await recordCourse("coord", E1, C1)).toMatchObject({ status: "success" });
      const history = await rows(E1);
      expect(history.map((r) => r.status)).toEqual(["revoked", "active"]);
      expect(history[0]).toMatchObject({ revoked_by_user_id: U.assessorA.id });
      expect(history[0].revoked_at).toBeInstanceOf(Date);
    });

    it("an already revoked completion cannot be revoked (or reactivated) again", async () => {
      await reset();
      await recordCourse("coord", E1, C1);
      const [row] = await rows(E1);
      as("coord");
      await actions.revokeCompletionAction(A.slug, row.id);
      expect(await actions.revokeCompletionAction(A.slug, row.id)).toEqual({
        status: "error",
        message: "Revoked completions cannot be changed.",
      });
    });

    it("an unassigned assessor cannot revoke", async () => {
      await reset();
      await recordCourse("coord", E1, C1);
      const [row] = await rows(E1);
      as("assessorB");
      expect(await actions.revokeCompletionAction(A.slug, row.id)).toMatchObject({
        message:
          "You can only record or revoke completions for cohorts where you are an assigned trainer.",
      });
      expect((await rows(E1))[0].status).toBe("active");
    });

    it("completions of completed enrollments are frozen", async () => {
      await reset();
      await recordCourse("coord", E2, C1);
      const [row] = await rows(E2);
      await withContext(U.owner.id, A.id);
      await q("UPDATE enrollments SET status = 'completed' WHERE id = $1", [E2]);
      await clearContext();
      as("coord");
      expect(await actions.revokeCompletionAction(A.slug, row.id)).toMatchObject({
        message: "Completions of completed or withdrawn enrollments cannot be changed.",
      });
    });

    it("unknown completion id: not found", async () => {
      as("coord");
      expect(await actions.revokeCompletionAction(A.slug, randomUUID())).toMatchObject({
        message: "Completion not found.",
      });
    });
  });

  // --------------------------------------------------------------------- audit
  it("audit events: recorded and revoked, by whom, without the note", async () => {
    await reset();
    await recordCourse("coord", E1, C1, A.slug, "Private remark about the learner");
    const [row] = await rows(E1);
    as("owner");
    await actions.revokeCompletionAction(A.slug, row.id);
    const events = await auditFor(row.id);
    expect(events.map((e) => [e.action, e.actor_user_id])).toEqual([
      ["completion.recorded", U.coord.id],
      ["completion.revoked", U.owner.id],
    ]);
    expect(events[0].details).toEqual({
      enrollmentId: E1,
      learnerUserId: U.learner1.id,
      kind: "course",
      courseId: C1,
      moduleId: null,
    });
    expect(JSON.stringify(events)).not.toContain("Private remark");
  });

  // ---------------------------------------------------------------- concurrency
  describe("concurrency", () => {
    it("two simultaneous records of the same course: exactly one succeeds", async () => {
      await reset();
      const [a, b] = [await actor("coord"), await actor("owner")];
      const results = await Promise.allSettled([
        service.recordCompletion(a, E1, { kind: "course", courseId: C2 }),
        service.recordCompletion(b, E1, { kind: "course", courseId: C2 }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(failed.reason.message).toBe(
        "This course is already marked as completed for this learner.",
      );
      expect((await rows(E1)).filter((r) => r.status === "active")).toHaveLength(1);
    });

    it("two simultaneous revokes of the same completion: exactly one succeeds", async () => {
      await reset();
      const done = await service.recordCompletion(await actor("coord"), E1, {
        kind: "course",
        courseId: C1,
      });
      const [a, b] = [await actor("coord"), await actor("assessorA")];
      const results = await Promise.allSettled([
        service.revokeCompletion(a, done.id),
        service.revokeCompletion(b, done.id),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(failed.reason.message).toBe("Revoked completions cannot be changed.");
      expect(await auditFor(done.id)).toHaveLength(2); // recorded + ONE revoked
    });

    it("revoking while the enrollment is being completed: never a revoke after completion", async () => {
      await reset();
      const done = await service.recordCompletion(await actor("coord"), E3, {
        kind: "course",
        courseId: C1,
      });
      const [a, b] = [await actor("coord"), await actor("owner")];
      const results = await Promise.allSettled([
        service.revokeCompletion(a, done.id),
        enrollmentsSvc.completeEnrollment(b, E3),
      ]);
      // The enrollment is always completed (revoking never blocks it for long).
      expect(results[1].status).toBe("fulfilled");
      const [completion] = await rows(E3);
      // (Timestamps cannot order the two: now() is each transaction's START time.)
      if (results[0].status === "fulfilled") {
        // Revoke won the race: it committed while the enrollment was still active.
        expect(completion.status).toBe("revoked");
      } else {
        // Completion won: the revoke was refused and the completion stays active.
        expect(results[0].reason.message).toBe(
          "Completions of completed or withdrawn enrollments cannot be changed.",
        );
        expect(completion.status).toBe("active");
      }
    });
  });
});
