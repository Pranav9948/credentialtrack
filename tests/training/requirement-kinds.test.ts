import { describe, expect, it } from "vitest";
import {
  requirementHint,
  requirementLabel,
  requirementStatus,
} from "@/app/org/[slug]/_training/progress-format";
import { DAY_MS, calculateProgress } from "@/server/training/progress-calc";
import type { ProgressRequirement } from "@/server/training/progress-calc";
import {
  certificateTitleField,
  certificateValidityField,
  programCreateSchema,
  programUpdateSchema,
} from "@/server/training/programs";

/**
 * Stage 11.4: the calculator for the new kinds (pass_assessment, minimum_programme_duration),
 * their input schemas, certificate-setting fields and the display helpers. No database.
 */
const pass = (id = "a1"): ProgressRequirement => ({
  id: `r-${id}`,
  kind: "pass_assessment",
  course: null,
  module: null,
  assessment: { id },
});
const duration = (minDays: number): ProgressRequirement => ({
  id: "r-dur",
  kind: "minimum_programme_duration",
  course: null,
  module: null,
  minDays,
});
const enrolledAt = new Date("2026-01-01T09:30:00Z");
const at = (ms: number) => new Date(enrolledAt.getTime() + ms);

describe("calculator: pass_assessment", () => {
  it("met only when the assessment is in the passed set", () => {
    expect(calculateProgress([pass()], []).items[0]).toMatchObject({
      met: false,
      score: 0,
      assessmentId: "a1",
    });
    expect(calculateProgress([pass()], [], { passedAssessmentIds: ["other"] }).complete).toBe(
      false,
    );
    const r = calculateProgress([pass()], [], { passedAssessmentIds: new Set(["a1"]) });
    expect(r).toMatchObject({ complete: true, percent: 100, metCount: 1, totalCount: 1 });
    expect(r.items[0]).toMatchObject({ met: true, score: 1 });
  });
});

describe("calculator: minimum_programme_duration (exact 24-hour days from the enrollment)", () => {
  const item = (now: Date, days = 30) =>
    calculateProgress([duration(days)], [], { enrolledAt, now }).items[0];

  it("one millisecond before the boundary: not met; exactly at it and after: met", () => {
    expect(item(at(30 * DAY_MS - 1))).toMatchObject({ met: false, elapsedDays: 29 });
    expect(item(at(30 * DAY_MS))).toMatchObject({ met: true, elapsedDays: 30, score: 1 });
    expect(item(at(45 * DAY_MS))).toMatchObject({ met: true, elapsedDays: 45, score: 1 });
  });

  it("partial score in proportion; elapsed days rounded down; met date = enrollment + N days", () => {
    const i = item(at(12.5 * DAY_MS));
    expect(i).toMatchObject({ met: false, elapsedDays: 12, requiredDays: 30 });
    expect(i.score).toBeCloseTo(12.5 / 30);
    expect(i.metAt?.toISOString()).toBe("2026-01-31T09:30:00.000Z");
  });

  it("a clock before the enrollment date counts as zero, never negative", () => {
    expect(item(at(-DAY_MS))).toMatchObject({ met: false, elapsedDays: 0, score: 0 });
  });

  it("1 day is the smallest requirement", () => {
    expect(item(at(DAY_MS - 1), 1).met).toBe(false);
    expect(item(at(DAY_MS), 1).met).toBe(true);
  });

  it("refuses invalid day counts or a missing date or clock (never guesses)", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => item(at(DAY_MS), bad), String(bad)).toThrow();
    }
    expect(() => calculateProgress([duration(5)], [], { now: new Date() })).toThrow();
    expect(() => calculateProgress([duration(5)], [], { enrolledAt })).toThrow();
  });
});

describe("calculator: old training-hours kinds (archived, never active)", () => {
  it("are never met, whatever else is done", () => {
    for (const kind of ["min_hours", "category_hours"] as const) {
      const r = calculateProgress([{ id: "r-old", kind, course: null, module: null }], []);
      expect(r).toMatchObject({ complete: false, percent: 0, metCount: 0, totalCount: 1 });
      expect(r.items[0]).toEqual({ requirementId: "r-old", kind, score: 0, met: false });
    }
  });
});

describe("calculator: several kinds together", () => {
  const reqs: ProgressRequirement[] = [
    { id: "c", kind: "course", course: { id: "c1" }, module: null },
    pass(),
    duration(10),
  ];
  const completions = [
    { kind: "course" as const, courseId: "c1", moduleId: null, status: "active" as const },
  ];

  it("complete only when every requirement is met", () => {
    const partial = calculateProgress(reqs, completions, {
      passedAssessmentIds: ["a1"],
      enrolledAt,
      now: at(5 * DAY_MS),
    });
    expect(partial).toMatchObject({ complete: false, metCount: 2, totalCount: 3 });
    // (1 + 1 + 0.5) / 3 = 83.3% -> rounded down.
    expect(partial.percent).toBe(83);
    const done = calculateProgress(reqs, completions, {
      passedAssessmentIds: ["a1"],
      enrolledAt,
      now: at(10 * DAY_MS),
    });
    expect(done).toMatchObject({ complete: true, percent: 100, metCount: 3 });
  });

  it("existing kinds need no context (unchanged behaviour)", () => {
    const old = calculateProgress(reqs.slice(0, 1), completions);
    expect(old).toMatchObject({ complete: true, metCount: 1, percent: 100 });
  });
});

describe("input schemas", () => {
  it("certificate title: trimmed, 1..200 characters, no control characters", () => {
    expect(certificateTitleField.parse("  Certificate of Training  ")).toBe(
      "Certificate of Training",
    );
    expect(certificateTitleField.parse("x".repeat(200))).toHaveLength(200);
    expect(certificateTitleField.parse("Zertifikat für Pflege – Stufe 2")).toBe(
      "Zertifikat für Pflege – Stufe 2",
    );
    for (const bad of ["", "   ", "x".repeat(201), "a\nb", "a\tb", "a\u0000b", "a\u007fb", 5]) {
      expect(certificateTitleField.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("certificate validity: whole months 1..120, or null for never expires", () => {
    for (const v of [1, 12, 120, null]) {
      expect(certificateValidityField.safeParse(v).success, String(v)).toBe(true);
    }
    for (const v of [0, 121, 1.5, "12", -1]) {
      expect(certificateValidityField.safeParse(v).success, String(v)).toBe(false);
    }
  });

  it("programs accept the settings as optional fields on create and update", () => {
    expect(programCreateSchema.parse({ name: "P" })).toEqual({ name: "P" });
    expect(
      programUpdateSchema.parse({ certificateTitle: " T ", certificateValidityMonths: null }),
    ).toEqual({ certificateTitle: "T", certificateValidityMonths: null });
  });
});

describe("display helpers", () => {
  const base = { id: "r", course: null, module: null };
  const asm = { ...base, kind: "pass_assessment" as const, assessment: { id: "a", title: "OSCE" } };
  const dur = { ...base, kind: "minimum_programme_duration" as const, minDays: 30 };
  const durItem = (elapsedDays: number, met: boolean) => ({
    requirementId: "r",
    kind: "minimum_programme_duration" as const,
    score: met ? 1 : elapsedDays / 30,
    met,
    elapsedDays,
    requiredDays: 30,
    metAt: new Date("2026-01-31T09:30:00Z"),
  });

  it("labels", () => {
    expect(requirementLabel(asm)).toBe("Pass assessment: OSCE");
    expect(requirementLabel(dur)).toBe("Enrolled for at least 30 days");
    expect(requirementLabel({ ...dur, minDays: 1 })).toBe("Enrolled for at least 1 day");
  });

  it("status: passed / not passed; elapsed and remaining days", () => {
    const item = { requirementId: "r", kind: "pass_assessment" as const, score: 0, met: false };
    expect(requirementStatus(asm, item)).toBe("Not passed yet");
    expect(requirementStatus(asm, { ...item, met: true, score: 1 })).toBe("Passed");
    expect(requirementStatus(dur, durItem(12, false))).toBe("12 of 30 days · 18 days to go");
    expect(requirementStatus(dur, durItem(29, false))).toBe("29 of 30 days · 1 day to go");
    expect(requirementStatus(dur, durItem(31, true))).toBe("31 days enrolled · met");
    expect(requirementStatus(dur, undefined)).toBe("Not yet");
  });

  it("learner hints explain open requirements only; the date is UTC", () => {
    expect(requirementHint(dur, durItem(12, false))).toBe(
      "Counted from your enrollment date; met on 2026-01-31 (UTC).",
    );
    expect(requirementHint(dur, durItem(31, true))).toBe("");
    expect(
      requirementHint(asm, { requirementId: "r", kind: "pass_assessment", score: 0, met: false }),
    ).toMatch(/Ask for your assessment/);
  });
});
