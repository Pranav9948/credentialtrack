import { describe, expect, it } from "vitest";
import { cohortCreateSchema, cohortUpdateSchema } from "@/server/training/cohorts";
import { changedFields } from "@/server/training/common";
import {
  programCreateSchema,
  programListQuerySchema,
  programUpdateSchema,
} from "@/server/training/programs";

/** Input validation for programs and cohorts (Stage 6.5). No database. */
describe("program input", () => {
  it("trims, and turns empty optional text into null", () => {
    expect(programCreateSchema.parse({ name: "  Aged Care ", code: " ", description: "" })).toEqual(
      {
        name: "Aged Care",
        code: null,
        description: null,
      },
    );
  });

  it("allows line breaks in descriptions, not in names or codes", () => {
    expect(
      programCreateSchema.parse({ name: "A", description: "Line 1\nLine 2" }).description,
    ).toBe("Line 1\nLine 2");
    expect(programCreateSchema.safeParse({ name: "A\nB" }).success).toBe(false);
    expect(programCreateSchema.safeParse({ name: "A", code: "X\tY" }).success).toBe(false);
    expect(programCreateSchema.safeParse({ name: "A", description: "bad\u0000" }).success).toBe(
      false,
    );
  });

  it.each([
    [{ name: "x".repeat(200) }, true],
    [{ name: "x".repeat(201) }, false],
    [{ name: "A", code: "c".repeat(50) }, true],
    [{ name: "A", code: "c".repeat(51) }, false],
    [{ name: "A", description: "d".repeat(2000) }, true],
    [{ name: "A", description: "d".repeat(2001) }, false],
    [{ name: "A", status: "active" }, false], // status is not set on create
    [{ name: "A", organizationId: "x" }, false], // unknown fields are rejected
  ])("%j -> valid: %s", (input, valid) => {
    expect(programCreateSchema.safeParse(input).success).toBe(valid);
  });

  it("update needs at least one field; status is active or archived", () => {
    expect(programUpdateSchema.safeParse({}).success).toBe(false);
    expect(programUpdateSchema.parse({ status: "archived" })).toEqual({ status: "archived" });
    expect(programUpdateSchema.safeParse({ status: "deleted" }).success).toBe(false);
    expect(programUpdateSchema.parse({ code: "" })).toEqual({ code: null }); // clear the code
  });

  it("list filter", () => {
    expect(programListQuerySchema.parse({})).toEqual({});
    expect(programListQuerySchema.safeParse({ status: "everything" }).success).toBe(false);
  });
});

describe("cohort input", () => {
  const base = { name: "March", startDate: "2027-03-01", endDate: "2027-06-30" };

  it.each([
    [{ ...base }, true],
    [{ ...base, endDate: "2027-03-01" }, true], // one-day cohort
    [{ ...base, endDate: "2027-02-28" }, false],
    [{ ...base, startDate: "2027-13-01" }, false],
    [{ ...base, startDate: "2027-02-29" }, false], // not a leap year
    [{ ...base, status: "planned" }, true],
    [{ ...base, status: "active" }, true],
    [{ ...base, status: "completed" }, false],
    [{ ...base, status: "cancelled" }, false],
    [{ ...base, capacity: 10 }, false],
  ])("create %j -> valid: %s", (input, valid) => {
    expect(cohortCreateSchema.safeParse(input).success).toBe(valid);
  });

  it("an end date before the start date is reported on endDate", () => {
    const result = cohortCreateSchema.safeParse({ ...base, endDate: "2027-01-01" });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(["endDate"]);
  });

  it("update needs at least one field and accepts every status (rules are checked against the stored cohort)", () => {
    expect(cohortUpdateSchema.safeParse({}).success).toBe(false);
    for (const status of ["planned", "active", "completed", "cancelled"]) {
      expect(cohortUpdateSchema.safeParse({ status }).success).toBe(true);
    }
  });
});

describe("changedFields", () => {
  it("lists only fields that are given and different", () => {
    expect(
      changedFields(
        { name: "A", code: null, status: "active" },
        { name: "A", code: "X", status: undefined },
      ),
    ).toEqual(["code"]);
  });
});
