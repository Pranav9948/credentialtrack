import { describe, expect, it } from "vitest";
import {
  calculateProgress,
  summarizeCohort,
  type CohortLearnerProgress,
  type ProgressCompletion,
  type ProgressRequirement,
} from "@/server/training/progress-calc";

/** Stage 8.1: the progress formula (docs: Stage 8 plan, sections 1-3). Pure - no database. */

const minHours = (hours: number, id = "req-hours"): ProgressRequirement => ({
  id,
  kind: "min_hours",
  minMinutes: hours * 60,
  course: null,
  module: null,
});
const course = (courseId: string): ProgressRequirement => ({
  id: `req-${courseId}`,
  kind: "course",
  minMinutes: null,
  course: { id: courseId },
  module: null,
});
const moduleReq = (courseId: string, moduleId: string): ProgressRequirement => ({
  id: `req-${moduleId}`,
  kind: "module",
  minMinutes: null,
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
    expect(calculateProgress([], 6000, [courseDone("c1")])).toEqual({
      applicable: false,
      percent: null,
      complete: false,
      metCount: 0,
      totalCount: 0,
      items: [],
    });
  });

  describe("minimum hours only (40 h)", () => {
    const reqs = [minHours(40)];
    it("0 approved minutes: 0%", () => {
      expect(calculateProgress(reqs, 0, [])).toMatchObject({ percent: 0, complete: false });
    });
    it("partial: 30 of 40 h = 75%", () => {
      const p = calculateProgress(reqs, 30 * 60, []);
      expect(p).toMatchObject({ percent: 75, complete: false, metCount: 0, totalCount: 1 });
      expect(p.items[0]).toMatchObject({
        score: 0.75,
        met: false,
        approvedMinutes: 1800,
        requiredMinutes: 2400,
      });
    });
    it("exactly met: 100%, complete", () => {
      expect(calculateProgress(reqs, 40 * 60, [])).toMatchObject({
        percent: 100,
        complete: true,
        metCount: 1,
      });
    });
    it("over the minimum: still 100% (score is capped at 1)", () => {
      const p = calculateProgress(reqs, 55 * 60, []);
      expect(p).toMatchObject({ percent: 100, complete: true });
      expect(p.items[0].score).toBe(1);
    });
    it("one minute short is 99%, never 100%", () => {
      expect(calculateProgress(reqs, 40 * 60 - 1, [])).toMatchObject({
        percent: 99,
        complete: false,
      });
    });
    it("floating-point safe: 70% is 70, not 69", () => {
      expect(calculateProgress([minHours(10)], 7 * 60, [])).toMatchObject({ percent: 70 });
    });
  });

  describe("courses and modules only", () => {
    const reqs = [course("c1"), course("c2"), moduleReq("c1", "m1"), moduleReq("c1", "m2")];
    it("nothing completed: 0%", () => {
      expect(calculateProgress(reqs, 0, [])).toMatchObject({
        percent: 0,
        metCount: 0,
        totalCount: 4,
      });
    });
    it("1 course + 1 module of 4: 50%", () => {
      const p = calculateProgress(reqs, 0, [courseDone("c1"), moduleDone("c1", "m2")]);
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
      expect(calculateProgress(reqs, 0, all)).toMatchObject({ percent: 100, complete: true });
    });
    it("a course completion does not satisfy a module requirement (and vice versa)", () => {
      const p = calculateProgress([moduleReq("c1", "m1"), course("c2")], 0, [
        courseDone("c1"),
        moduleDone("c2", "m9"),
      ]);
      expect(p).toMatchObject({ percent: 0, metCount: 0 });
    });
    it("completions of courses that are not required change nothing", () => {
      expect(calculateProgress([course("c1")], 0, [courseDone("other")])).toMatchObject({
        percent: 0,
      });
    });
  });

  it("the mixed example: 40 h minimum with 30 h approved + 2 courses, 1 done = 58%", () => {
    const p = calculateProgress([minHours(40), course("c1"), course("c2")], 30 * 60, [
      courseDone("c1"),
    ]);
    // (0.75 + 1 + 0) / 3 = 0.5833 -> floor -> 58
    expect(p).toMatchObject({
      applicable: true,
      percent: 58,
      complete: false,
      metCount: 1,
      totalCount: 3,
    });
  });

  it("revoked completions are ignored", () => {
    const reqs = [course("c1"), moduleReq("c1", "m1")];
    const p = calculateProgress(reqs, 0, [
      courseDone("c1", "revoked"),
      moduleDone("c1", "m1", "revoked"),
    ]);
    expect(p).toMatchObject({ percent: 0, complete: false, metCount: 0 });
    // ...but an active completion next to a revoked one counts.
    expect(
      calculateProgress(reqs, 0, [courseDone("c1", "revoked"), courseDone("c1")]),
    ).toMatchObject({ percent: 50, metCount: 1 });
  });

  it("pending hours are ignored: only approved minutes count", () => {
    const reqs = [minHours(40)];
    const totals = { approvedMinutes: 20 * 60, pendingMinutes: 100 * 60 };
    expect(calculateProgress(reqs, totals, [])).toMatchObject({ percent: 50, complete: false });
    expect(calculateProgress(reqs, { approvedMinutes: 0, pendingMinutes: 5000 }, [])).toMatchObject(
      {
        percent: 0,
      },
    );
  });

  it("never 100% before all requirements are met (even at 99.9%)", () => {
    // 1000 h minimum: 999 h 59 min approved = 99.998% hours score, plus one met course.
    const p = calculateProgress([minHours(1000), course("c1")], 1000 * 60 - 1, [courseDone("c1")]);
    expect(p.complete).toBe(false);
    expect(p.percent).toBe(99);
  });

  it("invalid input: negative or non-numeric approved minutes count as 0", () => {
    expect(calculateProgress([minHours(1)], -30, [])).toMatchObject({ percent: 0 });
    expect(calculateProgress([minHours(1)], Number.NaN, [])).toMatchObject({ percent: 0 });
  });

  it("a minimum-hours requirement without positive minutes is a programming error", () => {
    expect(() => calculateProgress([{ ...minHours(1), minMinutes: 0 }], 60, [])).toThrow(
      /positive number/,
    );
  });
});

describe("summarizeCohort", () => {
  const reqs = [minHours(10), course("c1")];
  const learner = (
    enrollmentId: string,
    status: CohortLearnerProgress["status"],
    approvedHours: number,
    courseCompleted: boolean,
    pendingMinutes = 0,
  ): CohortLearnerProgress => {
    const hours = { approvedMinutes: approvedHours * 60, pendingMinutes };
    return {
      enrollmentId,
      status,
      hours,
      progress: calculateProgress(reqs, hours, courseCompleted ? [courseDone("c1")] : []),
    };
  };

  it("zero learners: counts 0, average null, all-met 0 when requirements exist", () => {
    expect(summarizeCohort([], { requirementsConfigured: true })).toEqual({
      activeLearners: 0,
      completedLearners: 0,
      withdrawnLearners: 0,
      requirementsConfigured: true,
      averagePercent: null,
      allRequirementsMet: 0,
      approvedMinutes: 0,
      pendingMinutes: 0,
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
      learner("a1", "active", 10, true), // 100%
      learner("a2", "active", 5, false), // (0.5 + 0) / 2 = 25%
      learner("done", "completed", 0, false), // 0% - must not drag the average down
      learner("gone", "withdrawn", 10, true), // 100% - must not lift the average
    ];
    expect(summarizeCohort(learners)).toMatchObject({
      activeLearners: 2,
      completedLearners: 1,
      withdrawnLearners: 1,
      requirementsConfigured: true,
      averagePercent: 62, // floor((100 + 25) / 2)
      allRequirementsMet: 1, // a1 only (the withdrawn learner is not counted)
    });
  });

  it("hours totals cover active + completed, never withdrawn; pending shown separately", () => {
    const learners = [
      learner("a1", "active", 2, false, 30),
      learner("done", "completed", 3, false, 15),
      learner("gone", "withdrawn", 50, false, 999),
    ];
    expect(summarizeCohort(learners)).toMatchObject({ approvedMinutes: 300, pendingMinutes: 45 });
  });

  it("no requirements configured: average and all-met are null, hours still totalled", () => {
    const hours = { approvedMinutes: 120, pendingMinutes: 60 };
    const row: CohortLearnerProgress = {
      enrollmentId: "a1",
      status: "active",
      hours,
      progress: calculateProgress([], hours, []),
    };
    expect(summarizeCohort([row])).toMatchObject({
      activeLearners: 1,
      requirementsConfigured: false,
      averagePercent: null,
      allRequirementsMet: null,
      approvedMinutes: 120,
      pendingMinutes: 60,
    });
  });

  it("only completed/withdrawn learners: no active learners, average null", () => {
    expect(
      summarizeCohort([
        learner("done", "completed", 10, true),
        learner("gone", "withdrawn", 1, false),
      ]),
    ).toMatchObject({ activeLearners: 0, averagePercent: null, allRequirementsMet: 0 });
  });
});
