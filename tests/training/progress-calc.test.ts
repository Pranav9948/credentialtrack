import { describe, expect, it } from "vitest";
import {
  calculateProgress,
  summarizeCohort,
  type CohortLearnerProgress,
  type ProgressCompletion,
  type ProgressRequirement,
} from "@/server/training/progress-calc";

/** Stage 8.1: the progress formula (docs: Stage 8 plan, sections 1-3). Pure - no database. */

/** An old (archived) hours requirement: never active now, but never counted as met either. */
const oldHours = (id = "req-hours"): ProgressRequirement => ({
  id,
  kind: "min_hours",
  course: null,
  module: null,
});
const course = (courseId: string): ProgressRequirement => ({
  id: `req-${courseId}`,
  kind: "course",
  course: { id: courseId },
  module: null,
});
const moduleReq = (courseId: string, moduleId: string): ProgressRequirement => ({
  id: `req-${moduleId}`,
  kind: "module",
  course: { id: courseId },
  module: { id: moduleId },
});
const courseDone = (
  courseId: string,
  status: "active" | "revoked" = "active",
): ProgressCompletion => ({
  kind: "course",
  courseId,
  moduleId: null,
  status,
});
const moduleDone = (
  courseId: string,
  moduleId: string,
  status: "active" | "revoked" = "active",
): ProgressCompletion => ({ kind: "module", courseId, moduleId, status });

describe("calculateProgress", () => {
  it("no requirements: not applicable (null percent, not complete), never 0% or 100%", () => {
    expect(calculateProgress([], [courseDone("c1")])).toEqual({
      applicable: false,
      percent: null,
      complete: false,
      metCount: 0,
      totalCount: 0,
      items: [],
    });
  });

  it("an old training-hours requirement is never met (hours were removed)", () => {
    const p = calculateProgress([oldHours()], []);
    expect(p).toMatchObject({ applicable: true, percent: 0, complete: false, metCount: 0 });
    expect(p.items[0]).toEqual({
      requirementId: "req-hours",
      kind: "min_hours",
      score: 0,
      met: false,
    });
    expect(Object.keys(p.items[0])).not.toContain("approvedMinutes");
  });

  describe("courses and modules only", () => {
    const reqs = [course("c1"), course("c2"), moduleReq("c1", "m1"), moduleReq("c1", "m2")];
    it("nothing completed: 0%", () => {
      expect(calculateProgress(reqs, [])).toMatchObject({
        percent: 0,
        metCount: 0,
        totalCount: 4,
      });
    });
    it("1 course + 1 module of 4: 50%", () => {
      const p = calculateProgress(reqs, [courseDone("c1"), moduleDone("c1", "m2")]);
      expect(p).toMatchObject({ percent: 50, complete: false, metCount: 2 });
      expect(p.items.map((i) => i.met)).toEqual([true, false, false, true]);
    });
    it("everything completed: 100%, complete", () => {
      const all = [
        courseDone("c1"),
        courseDone("c2"),
        moduleDone("c1", "m1"),
        moduleDone("c1", "m2"),
      ];
      expect(calculateProgress(reqs, all)).toMatchObject({ percent: 100, complete: true });
    });
    it("a course completion does not satisfy a module requirement (and vice versa)", () => {
      const p = calculateProgress(
        [moduleReq("c1", "m1"), course("c2")],
        [courseDone("c1"), moduleDone("c2", "m9")],
      );
      expect(p).toMatchObject({ percent: 0, metCount: 0 });
    });
    it("completions of courses that are not required change nothing", () => {
      expect(calculateProgress([course("c1")], [courseDone("other")])).toMatchObject({
        percent: 0,
      });
    });
  });

  it("2 courses + 1 module, 1 course done = 33%", () => {
    const p = calculateProgress(
      [course("c1"), course("c2"), moduleReq("c2", "m1")],
      [courseDone("c1")],
    );
    expect(p).toMatchObject({
      applicable: true,
      percent: 33,
      complete: false,
      metCount: 1,
      totalCount: 3,
    });
  });

  it("revoked completions are ignored", () => {
    const reqs = [course("c1"), moduleReq("c1", "m1")];
    const p = calculateProgress(reqs, [
      courseDone("c1", "revoked"),
      moduleDone("c1", "m1", "revoked"),
    ]);
    expect(p).toMatchObject({ percent: 0, complete: false, metCount: 0 });
    // ...but an active completion next to a revoked one counts.
    expect(calculateProgress(reqs, [courseDone("c1", "revoked"), courseDone("c1")])).toMatchObject({
      percent: 50,
      metCount: 1,
    });
  });

  it("never 100% before all requirements are met", () => {
    const reqs = Array.from({ length: 7 }, (_, i) => course("c" + i));
    const p = calculateProgress(
      reqs,
      reqs.slice(1).map((r) => courseDone(r.course!.id)),
    );
    expect(p.complete).toBe(false);
    expect(p.percent).toBe(85);
  });
});

describe("summarizeCohort", () => {
  const reqs = [course("c0"), course("c1")];
  const learner = (
    enrollmentId: string,
    status: CohortLearnerProgress["status"],
    coursesDone: number,
  ): CohortLearnerProgress => ({
    enrollmentId,
    status,
    progress: calculateProgress(
      reqs,
      reqs.slice(0, coursesDone).map((r) => courseDone(r.course!.id)),
    ),
  });

  it("zero learners: counts 0, average null, all-met 0 when requirements exist", () => {
    expect(summarizeCohort([], { requirementsConfigured: true })).toEqual({
      activeLearners: 0,
      completedLearners: 0,
      withdrawnLearners: 0,
      requirementsConfigured: true,
      averagePercent: null,
      allRequirementsMet: 0,
    });
  });

  it("zero learners and no requirements: average and all-met are null", () => {
    expect(summarizeCohort([])).toMatchObject({
      requirementsConfigured: false,
      averagePercent: null,
      allRequirementsMet: null,
    });
  });

  it("only active learners are averaged; completed and withdrawn are counted separately", () => {
    const learners = [
      learner("a1", "active", 2), // 100%
      learner("a2", "active", 1), // 50%
      learner("done", "completed", 0), // 0% - must not drag the average down
      learner("gone", "withdrawn", 2), // 100% - must not lift the average
    ];
    expect(summarizeCohort(learners)).toMatchObject({
      activeLearners: 2,
      completedLearners: 1,
      withdrawnLearners: 1,
      requirementsConfigured: true,
      averagePercent: 75,
      allRequirementsMet: 1, // a1 only (the withdrawn learner is not counted)
    });
  });

  it("no requirements configured: average and all-met are null; no hours totals", () => {
    const row: CohortLearnerProgress = {
      enrollmentId: "a1",
      status: "active",
      progress: calculateProgress([], []),
    };
    const summary = summarizeCohort([row]);
    expect(summary).toMatchObject({
      activeLearners: 1,
      requirementsConfigured: false,
      averagePercent: null,
      allRequirementsMet: null,
    });
    expect(Object.keys(summary)).not.toContain("approvedMinutes");
  });

  it("only completed/withdrawn learners: no active learners, average null", () => {
    expect(
      summarizeCohort([learner("done", "completed", 2), learner("gone", "withdrawn", 0)]),
    ).toMatchObject({ activeLearners: 0, averagePercent: null, allRequirementsMet: 0 });
  });
});
