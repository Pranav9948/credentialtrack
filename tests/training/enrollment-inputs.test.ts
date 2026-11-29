import { describe, expect, it } from "vitest";
import {
  enrollSchema,
  enrollmentListQuerySchema,
  withdrawSchema,
} from "@/server/training/enrollments";

/** Input validation for enrollments (Stage 6.6). No database. */
describe("enrollment input", () => {
  const id = "7c4be3d0-1a6d-4711-a727-3ea786e26c28";

  it.each([
    [{ userId: id }, true],
    [{ userId: "not-a-uuid" }, false],
    [{}, false],
    [{ userId: id, status: "completed" }, false], // status is never chosen by the caller
    [{ userId: id, cohortId: id }, false], // the cohort comes from the URL
  ])("enrol %j -> valid: %s", (input, valid) => {
    expect(enrollSchema.safeParse(input).success).toBe(valid);
  });

  it("withdraw: optional note, trimmed, empty -> null, at most 500 characters, line breaks allowed", () => {
    expect(withdrawSchema.parse({})).toEqual({});
    expect(withdrawSchema.parse({ note: "  Moved away  " })).toEqual({ note: "Moved away" });
    expect(withdrawSchema.parse({ note: "   " })).toEqual({ note: null });
    expect(withdrawSchema.parse({ note: "Line 1\nLine 2" }).note).toBe("Line 1\nLine 2");
    expect(withdrawSchema.safeParse({ note: "n".repeat(500) }).success).toBe(true);
    expect(withdrawSchema.safeParse({ note: "n".repeat(501) }).success).toBe(false);
    expect(withdrawSchema.safeParse({ note: "bad\u0000" }).success).toBe(false);
  });

  it("withdraw: the reason can never be supplied by the caller", () => {
    expect(withdrawSchema.safeParse({ reason: "membership_removed" }).success).toBe(false);
    expect(withdrawSchema.safeParse({ withdrawalReason: "staff" }).success).toBe(false);
  });

  it("list filter", () => {
    for (const status of ["active", "completed", "withdrawn"]) {
      expect(enrollmentListQuerySchema.safeParse({ status }).success).toBe(true);
    }
    expect(enrollmentListQuerySchema.safeParse({ status: "deleted" }).success).toBe(false);
  });
});
