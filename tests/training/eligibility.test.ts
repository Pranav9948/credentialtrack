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
const courseReq: ProgressRequirement = {
  id: "r1",
  kind: "course",
  course: { id: "c1" },
  module: null,
};

describe("toEvaluation (database rows)", () => {
  const row = {
    enrollment_id: "e1",
    enrollment_status: "active" as const,
    eligible: false,
    reason: "requirements_not_met",
    requirement_id: "r1",
    kind: "course" as const,
    met: false,
    current_value: "0",
    required_value: "1",
    course_id: "c1",
    module_id: null,
    assessment_id: null,
  };

  it("parses bigint text exactly; no rows = not visible", () => {
    expect(toEvaluation([row])).toEqual({
      enrollmentId: "e1",
      status: "active",
      eligible: false,
      reason: "requirements_not_met",
      items: [item({ kind: "course", current: 0, required: 1, courseId: "c1" })],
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
  const progress = (done: boolean) =>
    calculateProgress(
      [courseReq],
      done ? [{ kind: "course", courseId: "c1", moduleId: null, status: "active" }] : [],
    );
  const courseItem = (met: boolean, current = met ? 1 : 0) =>
    item({ kind: "course", met, current, courseId: "c1" });

  it("agreement: no problems (met and not met)", () => {
    expect(checkEligibilityConsistency(evaluation([courseItem(false)]), progress(false))).toEqual(
      [],
    );
    expect(checkEligibilityConsistency(evaluation([courseItem(true)]), progress(true))).toEqual([]);
  });

  it("detects: met disagreement, value disagreement, missing or extra requirements, overall", () => {
    // The explanation says met but the database says not met.
    expect(
      checkEligibilityConsistency(evaluation([courseItem(false)]), progress(true)).join(" "),
    ).toMatch(/database met=false, explanation met=true/);
    // Same met, different value.
    expect(
      checkEligibilityConsistency(evaluation([courseItem(false, 1)]), progress(false)).join(" "),
    ).toMatch(/database value 1/);
    // A requirement only one side knows.
    expect(checkEligibilityConsistency(evaluation([]), progress(false)).join(" ")).toMatch(
      /not evaluated by the database/,
    );
    expect(
      checkEligibilityConsistency(
        evaluation([item({ kind: "course", requirementId: "rx", met: false, current: 0 })]),
        progress(false),
      ).join(" "),
    ).toMatch(/rx: missing from the explanation/);
    // Everything met, but the database says not eligible (or eligible while withdrawn).
    const met = [courseItem(true)];
    expect(
      checkEligibilityConsistency(evaluation(met, { eligible: false }), progress(true)).join(" "),
    ).toMatch(/overall: database eligible=false, explanation true/);
    expect(
      checkEligibilityConsistency(
        evaluation(met, { status: "withdrawn", eligible: true }),
        progress(true),
      ).join(" "),
    ).toMatch(/overall: database eligible=true, explanation false/);
  });

  it("withdrawn and not eligible; no requirements and not eligible: consistent", () => {
    expect(
      checkEligibilityConsistency(
        evaluation([courseItem(true)], {
          status: "withdrawn",
          eligible: false,
          reason: "withdrawn",
        }),
        progress(true),
      ),
    ).toEqual([]);
    expect(checkEligibilityConsistency(evaluation([]), calculateProgress([], []))).toEqual([]);
  });

  it("duration: compares exact milliseconds", () => {
    const enrolledAt = new Date("2026-01-01T00:00:00Z");
    const now = new Date(enrolledAt.getTime() + 30 * DAY_MS - 1);
    const p = calculateProgress(
      [
        {
          id: "r1",
          kind: "minimum_programme_duration",
          course: null,
          module: null,
          minDays: 30,
        },
      ],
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
    // An old (archived) hours requirement, should one ever be evaluated.
    expect(explainItem(item({ kind: "min_hours", current: 0, required: 6000 }))).toMatchObject({
      name: "Training hours (no longer used)",
      current: "—",
      required: "—",
      explanation: "Training hours are no longer used.",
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
      "Not passed yet — the trainer's assessment must be passed.",
    );
    const course = { course: { id: "c", name: "Clinical Foundations" } } as RequirementInfo;
    expect(explainItem(item({ kind: "course" }), course)).toMatchObject({
      name: "Course: Clinical Foundations",
      current: "Pending",
      explanation:
        "Pending — completed automatically when all its materials are done (a practical session is recorded by your trainer).",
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
        item({ kind: "course", requirementId: "a" }),
      ]),
    );
    const reqs = [{ id: "a" }, { id: "b" }] as RequirementInfo[];
    expect(eligibilityChecklist(e, reqs).map((i) => i.requirementId)).toEqual(["a", "b"]);
  });
});
