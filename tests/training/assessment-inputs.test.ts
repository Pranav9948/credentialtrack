import { describe, expect, it } from "vitest";
import {
  assessmentCreateSchema,
  assessmentCriteriaSchema,
  assessmentStatusSchema,
  assessmentUpdateSchema,
  criteriaListSchema,
} from "@/server/training/assessments";
import { recordAttemptSchema, voidAttemptSchema } from "@/server/training/assessment-attempts";

/** Stage 11.2: server-side validation of assessment input (the database checks again). */
const valid = {
  title: "Clinical Hand Hygiene",
  passMark: 70,
  maxAttempts: 3,
  criteria: [
    { name: "Hand preparation", maxPoints: 10 },
    { name: "Final evaluation", maxPoints: 90 },
  ],
};
const ok = (input: unknown) => assessmentCreateSchema.safeParse(input).success;
const message = (input: unknown) => {
  const r = assessmentCreateSchema.safeParse(input);
  return r.success ? null : r.error.issues[0].message;
};

describe("assessmentCreateSchema", () => {
  it("accepts a valid assessment; trims; optional course and description", () => {
    const r = assessmentCreateSchema.parse({
      ...valid,
      title: "  Clinical Hand Hygiene  ",
      description: "  ",
      courseId: null,
    });
    expect(r).toMatchObject({ title: "Clinical Hand Hygiene", description: null, courseId: null });
  });

  it("pass mark: whole number 1-100", () => {
    for (const v of [1, 50, 100]) expect(ok({ ...valid, passMark: v })).toBe(true);
    for (const v of [0, 101, -5, 70.5, "70", null, Number.NaN]) {
      expect(ok({ ...valid, passMark: v }), String(v)).toBe(false);
    }
    expect(message({ ...valid, passMark: 0 })).toBe(
      "The pass mark must be a whole number from 1 to 100.",
    );
  });

  it("maximum attempts: whole number 1-10", () => {
    for (const v of [1, 10]) expect(ok({ ...valid, maxAttempts: v })).toBe(true);
    for (const v of [0, 11, 2.5, "3"]) expect(ok({ ...valid, maxAttempts: v })).toBe(false);
  });

  it("criteria: 1-50, names 1-200 and different (ignoring case), points whole 1-1000", () => {
    expect(ok({ ...valid, criteria: [] })).toBe(false);
    expect(message({ ...valid, criteria: [] })).toBe("Add at least one criterion.");
    expect(
      ok({
        ...valid,
        criteria: Array.from({ length: 50 }, (_, i) => ({ name: `C${i}`, maxPoints: 1 })),
      }),
    ).toBe(true);
    expect(
      ok({
        ...valid,
        criteria: Array.from({ length: 51 }, (_, i) => ({ name: `C${i}`, maxPoints: 1 })),
      }),
    ).toBe(false);
    const dup = {
      ...valid,
      criteria: [
        { name: "Hand", maxPoints: 5 },
        { name: " HAND ", maxPoints: 5 },
      ],
    };
    expect(message(dup)).toBe("Each criterion needs a different name.");
    for (const c of [
      { name: "", maxPoints: 5 },
      { name: "x".repeat(201), maxPoints: 5 },
      { name: "Tab\there", maxPoints: 5 },
      { name: "A", maxPoints: 0 },
      { name: "A", maxPoints: 1001 },
      { name: "A", maxPoints: 2.5 },
      { name: "A", maxPoints: "10" },
      { name: "A" },
      { name: "A", maxPoints: 5, extra: true },
    ]) {
      expect(ok({ ...valid, criteria: [c] }), JSON.stringify(c)).toBe(false);
    }
  });

  it("title: required, 1-200, no control characters; unknown fields refused", () => {
    for (const t of ["", "   ", "x".repeat(201), "Bad\u0007title"]) {
      expect(ok({ ...valid, title: t })).toBe(false);
    }
    expect(ok({ ...valid, possiblePoints: 100 })).toBe(false);
    expect(ok({ ...valid, courseId: "not-a-uuid" })).toBe(false);
  });
});

describe("other assessment schemas", () => {
  it("update: at least one field; same rules; unknown fields refused", () => {
    expect(assessmentUpdateSchema.safeParse({}).success).toBe(false);
    expect(assessmentUpdateSchema.safeParse({ passMark: 80 }).success).toBe(true);
    expect(assessmentUpdateSchema.safeParse({ passMark: 101 }).success).toBe(false);
    expect(assessmentUpdateSchema.safeParse({ status: "archived" }).success).toBe(false);
  });

  it("criteria replacement and status", () => {
    expect(assessmentCriteriaSchema.safeParse({ criteria: valid.criteria }).success).toBe(true);
    expect(criteriaListSchema.safeParse([]).success).toBe(false);
    expect(assessmentStatusSchema.safeParse({ status: "archived" }).success).toBe(true);
    expect(assessmentStatusSchema.safeParse({ status: "deleted" }).success).toBe(false);
  });
});

// ------------------------------------------------------------------ Stage 11.3: attempts
describe("recordAttemptSchema (Stage 11.3)", () => {
  const c1 = "11111111-1111-4111-8111-111111111111";
  const c2 = "22222222-2222-4222-8222-222222222222";
  const first = (input: unknown) => {
    const r = recordAttemptSchema.safeParse(input);
    return r.success ? null : r.error.issues[0].message;
  };

  it("accepts whole points per criterion and an optional note (trimmed)", () => {
    const r = recordAttemptSchema.parse({
      scores: [
        { criterionId: c1, points: 0 },
        { criterionId: c2, points: 1000 },
      ],
      note: "  Good technique  ",
    });
    expect(r.note).toBe("Good technique");
    expect(
      recordAttemptSchema.safeParse({ scores: [{ criterionId: c1, points: 5 }] }).success,
    ).toBe(true);
  });

  it("refuses bad points: negative, fractional, too big, text, missing", () => {
    for (const points of [-1, 1.5, 1001, "5", null, undefined]) {
      expect(first({ scores: [{ criterionId: c1, points }] }), String(points)).toBe(
        "Points must be whole numbers from 0 to the criterion maximum.",
      );
    }
  });

  it("refuses missing, empty or duplicated scores and bad criterion ids", () => {
    expect(first({})).toBe("Score every criterion.");
    expect(first({ scores: [] })).toBe("Score every criterion.");
    expect(
      first({
        scores: [
          { criterionId: c1, points: 1 },
          { criterionId: c1, points: 2 },
        ],
      }),
    ).toBe("Score every criterion exactly once.");
    expect(
      recordAttemptSchema.safeParse({ scores: [{ criterionId: "not-a-uuid", points: 1 }] }).success,
    ).toBe(false);
    expect(
      first({
        scores: Array.from({ length: 51 }, (_, i) => ({
          criterionId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          points: 1,
        })),
      }),
    ).toBe("Score every criterion exactly once.");
  });

  it("strict: the browser cannot send totals, percentages, pass/fail or extra fields", () => {
    for (const extra of [
      { totalPoints: 100 },
      { scorePercent: 100 },
      { passed: true },
      { attemptNumber: 1 },
      { recordedByUserId: c1 },
    ]) {
      expect(
        recordAttemptSchema.safeParse({ scores: [{ criterionId: c1, points: 1 }], ...extra })
          .success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      recordAttemptSchema.safeParse({ scores: [{ criterionId: c1, points: 1, maxPoints: 1 }] })
        .success,
    ).toBe(false);
  });

  it("note: at most 1000 characters", () => {
    expect(
      recordAttemptSchema.safeParse({
        scores: [{ criterionId: c1, points: 1 }],
        note: "x".repeat(1001),
      }).success,
    ).toBe(false);
  });
});

describe("voidAttemptSchema (Stage 11.3)", () => {
  it("requires a real reason (trimmed, 1-1000 characters, no control characters)", () => {
    expect(voidAttemptSchema.parse({ reason: "  Wrong learner  " }).reason).toBe("Wrong learner");
    for (const reason of ["", "   ", undefined, "x".repeat(1001), "bad\u0007text"]) {
      expect(voidAttemptSchema.safeParse({ reason }).success, String(reason)).toBe(false);
    }
    expect(voidAttemptSchema.safeParse({}).error?.issues[0].message).toBe(
      "Please give a reason for voiding this attempt.",
    );
    expect(voidAttemptSchema.safeParse({ reason: "x", status: "recorded" }).success).toBe(false);
  });
});
