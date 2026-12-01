import { describe, expect, it } from "vitest";
import {
  NO_REQUIREMENTS,
  UNAVAILABLE,
  canRecordCompletions,
  completionTarget,
  metLabel,
  progressLabel,
  requirementLabel,
} from "@/app/org/[slug]/_training/progress-format";
import { calculateProgress } from "@/server/training/progress-calc";
import type { RequirementInfo } from "@/server/training/progress";

/** Stage 8.6: display helpers - formatting only (numbers come from the calculator). */

const reqs: RequirementInfo[] = [
  { id: "h", kind: "min_hours", minMinutes: 600, course: null, module: null },
  { id: "c", kind: "course", minMinutes: null, course: { id: "c1", name: "Theory" }, module: null },
  {
    id: "m",
    kind: "module",
    minMinutes: null,
    course: { id: "c1", name: "Theory" },
    module: { id: "m1", name: "Safety" },
  },
];

describe("progressLabel / metLabel", () => {
  it("shows the calculator's percent, and 'complete' only when complete", () => {
    const partial = calculateProgress(reqs, 300, [
      { kind: "course", courseId: "c1", moduleId: null, status: "active" },
    ]);
    expect(progressLabel(partial)).toBe("50%");
    expect(metLabel(partial)).toBe("1 of 3 requirements met");

    const done = calculateProgress(reqs, 600, [
      { kind: "course", courseId: "c1", moduleId: null, status: "active" },
      { kind: "module", courseId: "c1", moduleId: "m1", status: "active" },
    ]);
    expect(progressLabel(done)).toBe("100% · complete");
  });

  it("no requirements -> 'No requirements configured' (never 0% or 100%)", () => {
    const p = calculateProgress([], 6000, []);
    expect(progressLabel(p)).toBe(NO_REQUIREMENTS);
    expect(metLabel(p)).toBe("");
  });

  it("unavailable (earlier membership) -> 'Progress unavailable'", () => {
    expect(progressLabel(null)).toBe(UNAVAILABLE);
    expect(metLabel(null)).toBe("");
  });

  it("singular wording for one requirement", () => {
    expect(metLabel(calculateProgress([reqs[0]], 0, []))).toBe("0 of 1 requirement met");
  });
});

describe("requirementLabel / completionTarget", () => {
  it("describes each requirement kind", () => {
    expect(reqs.map(requirementLabel)).toEqual([
      "At least 10h of approved training",
      "Complete course: Theory",
      "Complete module: Safety (Theory)",
    ]);
  });

  it("names a completion from the requirements, or says it is no longer required", () => {
    expect(completionTarget({ kind: "course", courseId: "c1", moduleId: null }, reqs)).toBe(
      "Course: Theory",
    );
    expect(completionTarget({ kind: "module", courseId: "c1", moduleId: "m1" }, reqs)).toBe(
      "Module: Safety",
    );
    expect(completionTarget({ kind: "course", courseId: "gone", moduleId: null }, reqs)).toBe(
      "Course (no longer required)",
    );
  });
});

describe("canRecordCompletions (buttons only; the server decides again)", () => {
  it("owner, admin, coordinator: yes; assessor only when assigned; learner never", () => {
    for (const role of ["owner", "admin", "coordinator"] as const) {
      expect(canRecordCompletions(role, false)).toBe(true);
    }
    expect(canRecordCompletions("assessor", true)).toBe(true);
    expect(canRecordCompletions("assessor", false)).toBe(false);
    expect(canRecordCompletions("learner", true)).toBe(false);
  });
});
