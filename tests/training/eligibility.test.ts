import { describe, expect, it } from "vitest";
import {
  eligibilityChecklist,
  eligibilityHeadline,
  explainItem,
} from "@/app/org/[slug]/_training/eligibility-format";
import {
  checkEligibilityConsistency,
  toEvaluation,
  type Eligibility,
  type EligibilityEvaluation,
  type EligibilityItem,
} from "@/server/training/eligibility";
import {
  DAY_MS,
  calculateProgress,
  type ProgressRequirement,
} from "@/server/training/progress-calc";
import type { RequirementInfo } from "@/server/training/progress";

/**
 * Stage 11.5: the application side of eligibility - parsing the database rows, the consistency
 * check against the explanation, and the wording. No database (tests/db/eligibility.test.ts
 * compares both sides on real data).
 */

const item = (over: Partial<EligibilityItem> & Pick<EligibilityItem, "kind">): EligibilityItem => ({
  requirementId: "r1",
  met: false,
  current: 0,
  required: 1,
  hourCategory: null,
  courseId: null,
  moduleId: null,
  assessmentId: null,
  ...over,
});
const evaluation = (
  items: EligibilityItem[],
  over: Partial<EligibilityEvaluation> = {},
): EligibilityEvaluation => ({
  enrollmentId: "e1",
  status: "active",
  eligible: items.length > 0 && items.every((i) => i.met),
  reason:
    items.length === 0
      ? "no_requirements"
      : items.every((i) => i.met)
        ? "eligible"
        : "requirements_not_met",
  items,
  ...over,
});
const hoursReq: ProgressRequirement = {
  id: "r1",
  kind: "min_hours",
  minMinutes: 120,
  course: null,
  module: null,
};

describe("toEvaluation (database rows)", () => {
  const row = {
    enrollment_id: "e1",
    enrollment_status: "active" as const,
    eligible: false,
    reason: "requirements_not_met",
    requirement_id: "r1",
    kind: "min_hours" as const,
    met: false,
    current_value: "119",
    required_value: "120",
    hour_category: null,
    course_id: null,
    module_id: null,
    assessment_id: null,
  };

  it("parses bigint text exactly; no rows = not visible", () => {
    expect(toEvaluation([row])).toEqual({
      enrollmentId: "e1",
      status: "active",
      eligible: false,
      reason: "requirements_not_met",
      items: [item({ kind: "min_hours", current: 119, required: 120 })],
    });
    expect(toEvaluation([])).toBeNull();
  });

  it("no requirements: one row without a requirement gives no items", () => {
    const none = {
      ...row,
      reason: "no_requirements",
      requirement_id: null,
      kind: null,
      met: null,
      current_value: null,
      required_value: null,
    };
    expect(toEvaluation([none])).toMatchObject({ reason: "no_requirements", items: [] });
  });

  it("refuses unknown reasons and non-integer values", () => {
    expect(() => toEvaluation([{ ...row, reason: "maybe" }])).toThrow();
    expect(() => toEvaluation([{ ...row, current_value: "1.5" }])).toThrow();
    expect(() => toEvaluation([{ ...row, current_value: null }])).toThrow();
  });
});

describe("checkEligibilityConsistency (the explanation must agree with the database)", () => {
  const progress = (approved: number) => calculateProgress([hoursReq], approved, []);

  it("agreement: no problems (met and not met, exact boundary)", () => {
    expect(
      checkEligibilityConsistency(
        evaluation([item({ kind: "min_hours", met: false, current: 119, required: 120 })]),
        progress(119),
      ),
    ).toEqual([]);
    expect(
      checkEligibilityConsistency(
        evaluation([item({ kind: "min_hours", met: true, current: 120, required: 120 })]),
        progress(120),
      ),
    ).toEqual([]);
  });

  it("detects: met disagreement, value disagreement, missing or extra requirements, overall", () => {
    // The explanation says met (120) but the database says not met.
    expect(
      checkEligibilityConsistency(
        evaluation([item({ kind: "min_hours", met: false, current: 120, required: 120 })]),
        progress(120),
      ).join(" "),
    ).toMatch(/database met=false, explanation met=true/);
    // Same met, different numbers.
    expect(
      checkEligibilityConsistency(
        evaluation([item({ kind: "min_hours", met: false, current: 100, required: 120 })]),
        progress(110),
      ).join(" "),
    ).toMatch(/database 100\/120 min, explanation 110\/120 min/);
    // A requirement only one side knows.
    expect(checkEligibilityConsistency(evaluation([]), progress(0)).join(" ")).toMatch(
      /not evaluated by the database/,
    );
    expect(
      checkEligibilityConsistency(
        evaluation([item({ kind: "course", requirementId: "rx", met: false, current: 0 })]),
        progress(0),
      ).join(" "),
    ).toMatch(/rx: missing from the explanation/);
    // Everything met, but the database says not eligible (or eligible while withdrawn).
    const met = [item({ kind: "min_hours", met: true, current: 120, required: 120 })];
    expect(
      checkEligibilityConsistency(evaluation(met, { eligible: false }), progress(120)).join(" "),
    ).toMatch(/overall: database eligible=false, explanation true/);
    expect(
      checkEligibilityConsistency(
        evaluation(met, { status: "withdrawn", eligible: true }),
        progress(120),
      ).join(" "),
    ).toMatch(/overall: database eligible=true, explanation false/);
  });

  it("withdrawn and not eligible; no requirements and not eligible: consistent", () => {
    const met = [item({ kind: "min_hours", met: true, current: 120, required: 120 })];
    expect(
      checkEligibilityConsistency(
        evaluation(met, { status: "withdrawn", eligible: false, reason: "withdrawn" }),
        progress(120),
      ),
    ).toEqual([]);
    expect(checkEligibilityConsistency(evaluation([]), calculateProgress([], 0, []))).toEqual([]);
  });

  it("duration: compares exact milliseconds", () => {
    const enrolledAt = new Date("2026-01-01T00:00:00Z");
    const now = new Date(enrolledAt.getTime() + 30 * DAY_MS - 1);
    const p = calculateProgress(
      [
        {
          id: "r1",
          kind: "minimum_programme_duration",
          minMinutes: null,
          course: null,
          module: null,
          minDays: 30,
        },
      ],
      0,
      [],
      { enrolledAt, now },
    );
    const d = (current: number, met: boolean) =>
      evaluation([
        item({ kind: "minimum_programme_duration", met, current, required: 30 * DAY_MS }),
      ]);
    expect(checkEligibilityConsistency(d(30 * DAY_MS - 1, false), p)).toEqual([]);
    expect(checkEligibilityConsistency(d(30 * DAY_MS, true), p)).not.toEqual([]);
  });
});

describe("headline and checklist wording", () => {
  const ok = (ev: EligibilityEvaluation): Eligibility => ({
    evaluation: ev,
    consistent: true,
    problems: [],
  });

  it("the verdict is the database's; a consistency error shows no verdict", () => {
    const met = [item({ kind: "course", met: true, current: 1 })];
    expect(eligibilityHeadline(ok(evaluation(met)))).toMatchObject({
      tone: "eligible",
      title: "Eligible",
    });
    expect(
      eligibilityHeadline(
        ok(evaluation(met, { status: "withdrawn", eligible: false, reason: "withdrawn" })),
      ),
    ).toEqual({
      tone: "not-eligible",
      title: "Not eligible",
      detail: "Enrollment withdrawn — not eligible.",
    });
    expect(eligibilityHeadline(ok(evaluation([])))).toMatchObject({
      title: "Not eligible",
      detail: "No requirements are configured for this program yet.",
    });
    expect(
      eligibilityHeadline(ok(evaluation([...met, item({ kind: "module", requirementId: "r2" })])))
        .detail,
    ).toBe("1 of 2 requirements met.");
    const broken: Eligibility = { evaluation: evaluation(met), consistent: false, problems: ["x"] };
    expect(eligibilityHeadline(broken)).toMatchObject({
      tone: "unconfirmed",
      title: "Eligibility could not be confirmed",
    });
    expect(eligibilityHeadline(null).title).toBe("Eligibility unavailable");
  });

  it("explanations for every kind, from the database's values", () => {
    expect(explainItem(item({ kind: "min_hours", current: 5100, required: 6000 }))).toMatchObject({
      name: "Approved training hours",
      current: "85h",
      required: "100h",
      explanation: "Approved hours: 85h of 100h — 15h more approved time needed.",
    });
    expect(
      explainItem(
        item({
          kind: "category_hours",
          hourCategory: "practical",
          met: true,
          current: 1200,
          required: 1200,
        }),
      ),
    ).toMatchObject({
      name: "Practical / on-the-job hours",
      explanation: "Practical / on-the-job hours: 20h of 20h.",
    });
    const asm = {
      assessment: { id: "a", title: "Advanced Clinical Assessment" },
    } as RequirementInfo;
    expect(
      explainItem(item({ kind: "pass_assessment", met: true, current: 1 }), asm),
    ).toMatchObject({
      name: "Assessment: Advanced Clinical Assessment",
      current: "Passed",
      explanation: "Passed.",
    });
    expect(explainItem(item({ kind: "pass_assessment" }), asm).explanation).toBe(
      "Not passed yet — needs a passing attempt that has not been voided.",
    );
    const course = { course: { id: "c", name: "Clinical Foundations" } } as RequirementInfo;
    expect(explainItem(item({ kind: "course" }), course)).toMatchObject({
      name: "Course: Clinical Foundations",
      current: "Pending",
      explanation: "Pending — the course completion has not been recorded yet.",
    });
    const mod = {
      module: { id: "m", name: "Infection Control" },
      course: { id: "c", name: "Clinical Foundations" },
    } as RequirementInfo;
    expect(explainItem(item({ kind: "module", met: true, current: 1 }), mod)).toMatchObject({
      name: "Module: Infection Control (Clinical Foundations)",
      current: "Completed",
    });
    expect(
      explainItem(
        item({ kind: "minimum_programme_duration", current: 18.5 * DAY_MS, required: 30 * DAY_MS }),
      ),
    ).toMatchObject({
      name: "Time enrolled",
      current: "18 days",
      required: "30 days",
      explanation: "Enrolled for 18 of 30 days — 12 days to go.",
    });
  });

  it("checklist: the database's items in the program's requirement order", () => {
    const e = ok(
      evaluation([
        item({ kind: "module", requirementId: "b" }),
        item({ kind: "min_hours", requirementId: "a", current: 60, required: 120 }),
      ]),
    );
    const reqs = [{ id: "a" }, { id: "b" }] as RequirementInfo[];
    expect(eligibilityChecklist(e, reqs).map((i) => i.requirementId)).toEqual(["a", "b"]);
  });
});
