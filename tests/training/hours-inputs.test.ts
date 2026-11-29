import { describe, expect, it } from "vitest";
import {
  approveSchema,
  editHoursSchema,
  hoursListQuerySchema,
  logHoursSchema,
  rejectSchema,
  totalsOf,
} from "@/server/training/hours";

/** Input validation and totals for hour entries (Stage 6.7). No database. */
describe("hour entry input", () => {
  const base = { activityDate: "2027-03-01", minutes: 60, description: "Shadowed a shift" };

  it.each([
    [base, true],
    [{ ...base, minutes: 1 }, true],
    [{ ...base, minutes: 720 }, true],
    [{ ...base, minutes: 0 }, false],
    [{ ...base, minutes: 721 }, false],
    [{ ...base, minutes: 30.5 }, false],
    [{ ...base, minutes: "60" }, false],
    [{ ...base, activityDate: "2027-02-30" }, false],
    [{ ...base, description: "   " }, false],
    [{ ...base, description: "d".repeat(1001) }, false],
    [{ ...base, description: "Line 1\nLine 2" }, true],
    [{ ...base, description: "bad\u0000" }, false],
    [{ ...base, status: "approved" }, false],
    [{ ...base, learnerUserId: "x" }, false],
  ])("log %j -> valid: %s", (input, valid) => {
    expect(logHoursSchema.safeParse(input).success).toBe(valid);
  });

  it("edit needs at least one field and never accepts review or status fields", () => {
    expect(editHoursSchema.safeParse({}).success).toBe(false);
    expect(editHoursSchema.safeParse({ minutes: 10 }).success).toBe(true);
    expect(editHoursSchema.safeParse({ status: "withdrawn" }).success).toBe(false);
    expect(editHoursSchema.safeParse({ reviewNote: "x" }).success).toBe(false);
  });

  it("approve: optional note; reject: required, trimmed note", () => {
    expect(approveSchema.parse({})).toEqual({});
    expect(approveSchema.parse({ note: "  " })).toEqual({ note: null });
    expect(rejectSchema.safeParse({}).success).toBe(false);
    expect(rejectSchema.safeParse({ note: "   " }).success).toBe(false);
    expect(rejectSchema.parse({ note: "  Wrong date  " })).toEqual({ note: "Wrong date" });
    expect(rejectSchema.safeParse({ note: "n".repeat(1001) }).success).toBe(false);
  });

  it("list filter", () => {
    for (const status of ["submitted", "approved", "rejected", "withdrawn"]) {
      expect(hoursListQuerySchema.safeParse({ status }).success).toBe(true);
    }
    expect(hoursListQuerySchema.safeParse({ status: "pending" }).success).toBe(false);
  });
});

describe("totals", () => {
  it("approved minutes count approved only; pending minutes count submitted only", () => {
    expect(
      totalsOf([
        { status: "approved", minutes: 30 },
        { status: "approved", minutes: 10 },
        { status: "submitted", minutes: 15 },
        { status: "rejected", minutes: 45 },
        { status: "withdrawn", minutes: 60 },
      ]),
    ).toEqual({ approvedMinutes: 40, pendingMinutes: 15 });
    expect(totalsOf([])).toEqual({ approvedMinutes: 0, pendingMinutes: 0 });
  });
});
