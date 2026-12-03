import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 7.3 training UI, end to end against the real test database as the restricted app role:
 * the real Server Actions, the real permission decision (evaluateOrgAccess - only the session
 * cookie is replaced by `as(user)`), the Stage 6 services, RLS and the database guards.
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

describe.skipIf(!hasTestDatabase)("training UI actions (real database)", () => {
  let A_: typeof import("@/app/org/[slug]/_training/actions");
  let views: typeof import("@/server/training/views");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t73-${run}-${label}`,
    email: `${label}.${run}@t73.example`,
    name: `T73 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    learner: mk("learner"),
    learner2: mk("learner2"),
    otherOwner: mk("otherowner"),
  };
  type Key = keyof typeof U;
  const A = { id: randomUUID(), slug: `t73-${run}-a` };
  const B = { id: randomUUID(), slug: `t73-${run}-b` };
  const idle = { status: "idle" as const };
  const fd = (fields: Record<string, string> = {}) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };
  const day = (offset: number) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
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

  let programId = "";
  let cohortId = "";
  let enrollmentId = "";
  let enrollment2Id = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    A_ = await import("@/app/org/[slug]/_training/actions");
    views = await import("@/server/training/views");
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T73 A',$3), ($4,$5,'T73 B',$6)",
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.otherOwner.id],
    );
    const add = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        org,
        user,
        role,
      ]);
    await add(A.id, U.owner.id, "owner");
    await add(A.id, U.admin.id, "admin");
    await add(A.id, U.coord.id, "coordinator");
    await add(A.id, U.assessor.id, "assessor");
    await add(A.id, U.learner.id, "learner");
    await add(A.id, U.learner2.id, "learner");
    await add(B.id, U.otherOwner.id, "owner");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t73-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  const entries = async (enrollment: string) =>
    (
      await q(
        "SELECT id, status, minutes, review_note FROM hour_entries WHERE enrollment_id = $1 ORDER BY created_at",
        [enrollment],
      )
    ).rows as { id: string; status: string; minutes: number; review_note: string | null }[];

  // --------------------------------------------------------------------------- programs
  describe("programs", () => {
    it("a coordinator creates a program; a duplicate name is a friendly field error", async () => {
      as("coord");
      const ok = await A_.createProgramAction(A.slug, idle, fd({ name: "Forklift", code: "FL-1" }));
      expect(ok).toEqual({ status: "success", message: 'Program "Forklift" created.' });
      programId = (await q("SELECT id FROM programs WHERE organization_id = $1", [A.id])).rows[0]
        .id;

      const dup = await A_.createProgramAction(A.slug, idle, fd({ name: "Forklift" }));
      expect(dup).toMatchObject({
        status: "error",
        fieldErrors: { name: "A program with this name already exists." },
      });
    });

    it("assessors and learners cannot create programs", async () => {
      for (const u of ["assessor", "learner"] as const) {
        as(u);
        expect(await A_.createProgramAction(A.slug, idle, fd({ name: `X ${u}` }))).toEqual({
          status: "error",
          message: "You do not have permission to manage programs.",
        });
      }
      expect(
        (await q("SELECT count(*)::int AS n FROM programs WHERE organization_id = $1", [A.id]))
          .rows[0].n,
      ).toBe(1);
    });

    it("an admin edits the program", async () => {
      as("admin");
      expect(
        await A_.updateProgramAction(
          A.slug,
          programId,
          idle,
          fd({ name: "Forklift Safety", code: "", description: "Basics" }),
        ),
      ).toMatchObject({ status: "success" });
      const row = (
        await q("SELECT name, code, description FROM programs WHERE id = $1", [programId])
      ).rows[0];
      expect(row).toEqual({ name: "Forklift Safety", code: null, description: "Basics" });
    });

    it("cross-organization: another org's owner cannot touch it, via either slug", async () => {
      as("otherOwner");
      expect(await A_.updateProgramAction(A.slug, programId, idle, fd({ name: "Hacked" }))).toEqual(
        {
          status: "error",
          message: "Organization not found.",
        },
      );
      expect(
        await A_.updateProgramAction(B.slug, programId, idle, fd({ name: "Hacked" })),
      ).toMatchObject({
        status: "error",
        message: "Program not found.",
      });
      await expect(
        views.getProgramPageData(await actor("otherOwner", B.slug), programId),
      ).rejects.toThrow("Program not found.");
      expect((await q("SELECT name FROM programs WHERE id = $1", [programId])).rows[0].name).toBe(
        "Forklift Safety",
      );
    });

    it("archive blocks new cohorts; unarchive allows them again", async () => {
      as("coord");
      expect(await A_.setProgramStatusAction(A.slug, programId, "archived")).toEqual({
        status: "success",
        message: "Program archived.",
      });
      expect(
        await A_.createCohortAction(
          A.slug,
          programId,
          idle,
          fd({ name: "C0", startDate: day(-1), endDate: day(1) }),
        ),
      ).toMatchObject({
        status: "error",
        message: "Archived programs cannot receive new cohorts.",
      });
      expect(await A_.setProgramStatusAction(A.slug, programId, "active")).toEqual({
        status: "success",
        message: "Program unarchived.",
      });
    });
  });

  // ---------------------------------------------------------------------------- cohorts
  describe("cohorts", () => {
    it("validates dates, creates a planned cohort, then follows the status rules", async () => {
      as("coord");
      const bad = await A_.createCohortAction(
        A.slug,
        programId,
        idle,
        fd({ name: "Winter", startDate: day(5), endDate: day(-5) }),
      );
      expect(bad.fieldErrors?.endDate).toBe("End date cannot be before the start date.");

      expect(
        await A_.createCohortAction(
          A.slug,
          programId,
          idle,
          fd({ name: "Winter", startDate: day(-20), endDate: day(20), status: "planned" }),
        ),
      ).toMatchObject({ status: "success" });
      cohortId = (await q("SELECT id FROM cohorts WHERE program_id = $1", [programId])).rows[0].id;

      const skip = await A_.setCohortStatusAction(A.slug, cohortId, "completed");
      expect(skip).toMatchObject({
        status: "error",
        message: "That cohort status change is not allowed.",
      });

      expect(
        await A_.updateCohortAction(
          A.slug,
          cohortId,
          idle,
          fd({ name: "Winter 2026", startDate: day(-20), endDate: day(20) }),
        ),
      ).toMatchObject({
        status: "success",
      });
      expect(await A_.setCohortStatusAction(A.slug, cohortId, "active")).toEqual({
        status: "success",
        message: "Cohort is now active.",
      });
    });

    it("an assessor can view the cohort but not change it", async () => {
      const d = await views.getCohortPageData(await actor("assessor"), cohortId);
      expect(d.cohort.name).toBe("Winter 2026");
      expect(d.canManageCohort).toBe(false);
      expect(d.canEnroll).toBe(false);
      expect(d.canReviewHours).toBe(true);
      as("assessor");
      expect(await A_.updateCohortAction(A.slug, cohortId, idle, fd({ name: "X" }))).toMatchObject({
        message: "You do not have permission to manage cohorts.",
      });
    });

    it("a malformed or foreign cohort id is not found", async () => {
      await expect(views.getCohortPageData(await actor("coord"), "nope")).rejects.toThrow(
        "Cohort not found.",
      );
      await expect(
        views.getCohortPageData(await actor("otherOwner", B.slug), cohortId),
      ).rejects.toThrow("Cohort not found.");
    });
  });

  // ------------------------------------------------------------------------ enrollments
  describe("enrollments", () => {
    it("the learner selector offers only active learners who are not enrolled", async () => {
      const d = await views.getCohortPageData(await actor("coord"), cohortId);
      expect(d.candidates.map((m) => m.userId).sort()).toEqual(
        [U.learner.id, U.learner2.id].sort(),
      );
    });

    it("enrols learners; staff cannot be enrolled; duplicates are refused", async () => {
      as("coord");
      expect(
        await A_.enrollLearnerAction(A.slug, cohortId, idle, fd({ userId: U.learner.id })),
      ).toEqual({
        status: "success",
        message: `${U.learner.name} enrolled.`,
      });
      expect(
        await A_.enrollLearnerAction(A.slug, cohortId, idle, fd({ userId: U.learner2.id })),
      ).toMatchObject({
        status: "success",
      });
      expect(
        await A_.enrollLearnerAction(A.slug, cohortId, idle, fd({ userId: U.assessor.id })),
      ).toMatchObject({
        status: "error",
        message: "Only learners can be enrolled.",
      });
      expect(
        await A_.enrollLearnerAction(A.slug, cohortId, idle, fd({ userId: U.learner.id })),
      ).toMatchObject({
        status: "error",
        message: "This learner is already enrolled in this cohort.",
      });
      expect(
        await A_.enrollLearnerAction(A.slug, cohortId, idle, fd({ userId: U.otherOwner.id })),
      ).toMatchObject({
        status: "error",
        message: "Member not found.",
      });
      const rows = (await q("SELECT id, user_id FROM enrollments WHERE cohort_id = $1", [cohortId]))
        .rows;
      enrollmentId = rows.find((r) => r.user_id === U.learner.id).id;
      enrollment2Id = rows.find((r) => r.user_id === U.learner2.id).id;

      const d = await views.getCohortPageData(await actor("coord"), cohortId);
      expect(d.candidates).toEqual([]);
      expect(d.enrollments.map((e) => e.status)).toEqual(["active", "active"]);
    });

    it("assessors and learners cannot enrol or withdraw", async () => {
      for (const u of ["assessor", "learner"] as const) {
        as(u);
        expect(await A_.withdrawEnrollmentAction(A.slug, enrollmentId, idle, fd())).toMatchObject({
          message: "You do not have permission to manage enrollments.",
        });
      }
    });
  });

  // ------------------------------------------------------------------------------ hours
  describe("learner hours", () => {
    it("logs hours with friendly errors for bad input and dates", async () => {
      as("learner");
      const future = await A_.logHoursAction(
        A.slug,
        enrollmentId,
        idle,
        fd({ activityDate: day(10), minutes: "60", description: "Practice" }),
      );
      expect(future.fieldErrors?.activityDate).toBe(
        "The activity date must be within the cohort dates and not in the future.",
      );
      const noMinutes = await A_.logHoursAction(
        A.slug,
        enrollmentId,
        idle,
        fd({ activityDate: day(-1), minutes: "", description: "x" }),
      );
      expect(noMinutes.status).toBe("error");
      for (const [minutes, text] of [
        ["90", "Theory"],
        ["30", "Drill"],
        ["45", "Yard"],
      ]) {
        expect(
          await A_.logHoursAction(
            A.slug,
            enrollmentId,
            idle,
            fd({ activityDate: day(-1), minutes, description: text }),
          ),
        ).toEqual({
          status: "success",
          message: expect.stringMatching(
            /^Submitted \d+(h|m)( \d+m)? for review\. You can edit or withdraw it until it is reviewed\.$/,
          ),
        });
      }
      expect((await entries(enrollmentId)).map((e) => e.minutes)).toEqual([90, 30, 45]);
    });

    it("edits and withdraws own submitted entries; a withdrawn entry cannot be edited", async () => {
      as("learner");
      const [first, second] = await entries(enrollmentId);
      expect(
        await A_.editHoursAction(
          A.slug,
          first.id,
          idle,
          fd({ activityDate: day(-2), minutes: "120", description: "Theory (long)" }),
        ),
      ).toEqual({
        status: "success",
        message: "Changes saved. The entry is still waiting for review.",
      });
      expect(await A_.withdrawHoursAction(A.slug, second.id)).toEqual({
        status: "success",
        message: "Entry withdrawn. It will not be reviewed and does not count.",
      });
      expect(
        await A_.editHoursAction(A.slug, second.id, idle, fd({ minutes: "10" })),
      ).toMatchObject({
        status: "error",
        message:
          "This entry has already been reviewed or withdrawn, so it can no longer be changed. Refresh the page to see its current status.",
      });
      const rows = await entries(enrollmentId);
      expect(rows.map((e) => [e.minutes, e.status])).toEqual([
        [120, "submitted"],
        [30, "withdrawn"],
        [45, "submitted"],
      ]);
    });

    it("another learner cannot log on, edit or withdraw someone else's enrollment/entries", async () => {
      as("learner2");
      const [first] = await entries(enrollmentId);
      expect(
        await A_.logHoursAction(
          A.slug,
          enrollmentId,
          idle,
          fd({ activityDate: day(-1), minutes: "60", description: "x" }),
        ),
      ).toMatchObject({ status: "error", message: "Enrollment not found." });
      expect(await A_.withdrawHoursAction(A.slug, first.id)).toMatchObject({ status: "error" });
      expect(await A_.editHoursAction(A.slug, first.id, idle, fd({ minutes: "1" }))).toMatchObject({
        status: "error",
      });
      expect((await entries(enrollmentId))[0]).toMatchObject({ minutes: 120, status: "submitted" });
    });

    it("staff cannot log hours (learners only)", async () => {
      as("coord");
      expect(
        await A_.logHoursAction(
          A.slug,
          enrollmentId,
          idle,
          fd({ activityDate: day(-1), minutes: "60", description: "x" }),
        ),
      ).toMatchObject({ message: "Only learners can log their own hours." });
    });
  });

  describe("staff review", () => {
    it("learners cannot review hours, not even their own", async () => {
      as("learner");
      const [first] = await entries(enrollmentId);
      expect(await A_.approveHoursAction(A.slug, first.id, idle, fd())).toMatchObject({
        message: "You do not have permission to review hours.",
      });
      expect((await entries(enrollmentId))[0].status).toBe("submitted");
    });

    it("the queue shows submitted entries with learner, date, minutes and description", async () => {
      const d = await views.getHoursReviewData(await actor("assessor"), cohortId);
      expect(d.queue.map((h) => [h.learner?.name, h.minutes, h.description])).toEqual([
        [U.learner.name, 120, "Theory (long)"],
        [U.learner.name, 45, "Yard"],
      ]);
      expect(d.cohortTotals).toEqual({ approvedMinutes: 0, pendingMinutes: 165 });
    });

    it("an assessor approves; rejecting needs a note; reviewed status and totals update", async () => {
      as("assessor");
      const [first, , third] = await entries(enrollmentId);
      // Stage 10.3: not a trainer of this cohort yet -> refused with a clear message.
      expect(await A_.approveHoursAction(A.slug, first.id, idle, fd({ note: "" }))).toEqual({
        status: "error",
        message: "You can only review hours for cohorts where you are an assigned trainer.",
      });
      expect((await entries(enrollmentId))[0].status).toBe("submitted");
      await q(
        "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
        [A.id, cohortId, U.assessor.id],
      );
      expect(await A_.approveHoursAction(A.slug, first.id, idle, fd({ note: "" }))).toEqual({
        status: "success",
        message: "Approved 2h for T73 learner. These hours now count toward progress.",
      });
      expect(await A_.rejectHoursAction(A.slug, third.id, idle, fd({ note: "" }))).toMatchObject({
        status: "error",
        fieldErrors: { note: "Please give a reason." },
      });
      expect(
        await A_.rejectHoursAction(A.slug, third.id, idle, fd({ note: "No evidence" })),
      ).toEqual({
        status: "success",
        message: "Rejected 45m for T73 learner. The learner can see your reason.",
      });
      expect(await A_.approveHoursAction(A.slug, first.id, idle, fd())).toMatchObject({
        status: "error",
      });

      const d = await views.getHoursReviewData(await actor("assessor"), cohortId);
      expect(d.queue).toEqual([]);
      const reviewed = await views.getHoursReviewData(await actor("assessor"), cohortId, {
        status: "all",
      });
      // "All statuses" (Stage 10.8) also lists the entry the learner withdrew earlier.
      expect(reviewed.queue.map((h) => h.status).sort()).toEqual([
        "approved",
        "rejected",
        "withdrawn",
      ]);
      expect(d.cohortTotals).toEqual({ approvedMinutes: 120, pendingMinutes: 0 });
      expect(d.totals.find((t) => t.enrollmentId === enrollmentId)).toMatchObject({
        approvedMinutes: 120,
        pendingMinutes: 0,
      });
    });

    it("another organization cannot see or review the queue", async () => {
      await expect(
        views.getHoursReviewData(await actor("otherOwner", B.slug), cohortId),
      ).rejects.toThrow("Cohort not found.");
      as("otherOwner");
      const [first] = await entries(enrollmentId);
      expect(await A_.rejectHoursAction(B.slug, first.id, idle, fd({ note: "x" }))).toMatchObject({
        status: "error",
        message: "Hour entry not found.",
      });
    });
  });

  describe("My training", () => {
    it("shows the learner's own enrollment, totals and the rejection note", async () => {
      const [item] = await views.getMyTrainingData(await actor("learner"));
      expect(item).toMatchObject({
        id: enrollmentId,
        status: "active",
        canLog: true,
        program: { name: "Forklift Safety" },
        cohort: { name: "Winter 2026", status: "active" },
      });
      expect(item.hours?.totals).toEqual({ approvedMinutes: 120, pendingMinutes: 0 });
      expect(item.hours?.entries.find((e) => e.status === "rejected")?.reviewNote).toBe(
        "No evidence",
      );
      // Only their own: learner2's enrollment is not here.
      const mine = await views.getMyTrainingData(await actor("learner"));
      expect(mine.map((e) => e.id)).toEqual([enrollmentId]);
    });
  });

  describe("completing and withdrawing", () => {
    it("completes an active enrollment; it is then final", async () => {
      as("coord");
      expect(await A_.completeEnrollmentAction(A.slug, enrollmentId)).toEqual({
        status: "success",
        message: "Enrollment completed.",
      });
      expect(await A_.withdrawEnrollmentAction(A.slug, enrollmentId, idle, fd())).toMatchObject({
        status: "error",
        message: "Completed or withdrawn enrollments cannot be changed.",
      });
      const [item] = await views.getMyTrainingData(await actor("learner"));
      expect(item).toMatchObject({ status: "completed", canLog: false });
    });

    it("withdraws an active enrollment with a note; the learner can no longer log hours", async () => {
      as("coord");
      expect(
        await A_.withdrawEnrollmentAction(A.slug, enrollment2Id, idle, fd({ note: "Moved away" })),
      ).toEqual({
        status: "success",
        message: "Enrollment withdrawn.",
      });
      const row = (
        await q("SELECT status, withdrawal_note FROM enrollments WHERE id = $1", [enrollment2Id])
      ).rows[0];
      expect(row).toEqual({ status: "withdrawn", withdrawal_note: "Moved away" });
      as("learner2");
      expect(
        await A_.logHoursAction(
          A.slug,
          enrollment2Id,
          idle,
          fd({ activityDate: day(-1), minutes: "60", description: "x" }),
        ),
      ).toMatchObject({ status: "error" });
    });
  });
});
