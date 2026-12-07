import { describe, expect, it } from "vitest";
import {
  MAX_RANGE_YEARS,
  addYears,
  dateRangeError,
  dateRangeProblem,
  isCalendarDate,
} from "@/lib/date-range";

/**
 * Stage 12.3: the report date-range rule (design §6) - real calendar days, start not after end,
 * at most 10 years. Pure string arithmetic (no timezone involved).
 */
describe("report date ranges", () => {
  it("the limit is 10 years", () => {
    expect(MAX_RANGE_YEARS).toBe(10);
  });

  it("real calendar days only (1900-2999)", () => {
    for (const ok of ["2026-01-31", "2024-02-29", "2000-02-29", "1900-01-01", "2999-12-31"]) {
      expect(isCalendarDate(ok), ok).toBe(true);
    }
    for (const bad of [
      "2026-02-29", // not a leap year
      "1900-02-29", // not a leap year (century)
      "2026-02-30",
      "2026-13-01",
      "2026-00-10",
      "2026-04-31",
      "1899-12-31",
      "3000-01-01",
      "2026-1-1",
      "26-01-01",
      "2026/01/01",
      "2026-01-01T00:00:00Z",
      "",
      " 2026-01-01",
      null,
      20260101,
    ]) {
      expect(isCalendarDate(bad), String(bad)).toBe(false);
    }
  });

  it("adds years on the calendar (29 February -> 28 February when needed)", () => {
    expect(addYears("2016-03-15", 10)).toBe("2026-03-15");
    expect(addYears("2016-02-29", 10)).toBe("2026-02-28");
    expect(addYears("2020-02-29", 4)).toBe("2024-02-29");
    expect(addYears("2026-03-15", -10)).toBe("2016-03-15");
    expect(addYears("1999-12-31", 10)).toBe("2009-12-31");
    expect(() => addYears("bad", 1)).toThrow();
  });

  it("valid ranges, open ranges and exactly 10 years are allowed", () => {
    expect(dateRangeProblem("2026-01-01", "2026-12-31")).toBeNull();
    expect(dateRangeProblem("2026-05-01", "2026-05-01")).toBeNull(); // one day
    expect(dateRangeProblem("2016-03-15", "2026-03-15")).toBeNull(); // exactly 10 years
    expect(dateRangeProblem("2016-02-29", "2026-02-28")).toBeNull(); // exactly 10 years (leap)
    expect(dateRangeProblem("1900-01-01", undefined)).toBeNull(); // open end
    expect(dateRangeProblem(undefined, "2999-12-31")).toBeNull(); // open start
    expect(dateRangeProblem("", "")).toBeNull();
    expect(dateRangeProblem(null, null)).toBeNull();
  });

  it("more than 10 years is refused (one day is enough)", () => {
    expect(dateRangeProblem("2016-03-15", "2026-03-16")).toBe("too_wide");
    expect(dateRangeProblem("2016-02-29", "2026-03-01")).toBe("too_wide");
    expect(dateRangeProblem("1900-01-01", "2999-12-31")).toBe("too_wide");
  });

  it("a start after the end is refused", () => {
    expect(dateRangeProblem("2026-05-02", "2026-05-01")).toBe("backwards");
    expect(dateRangeProblem("2030-01-01", "2010-01-01")).toBe("backwards");
  });

  it("invalid dates are refused, whichever end", () => {
    expect(dateRangeProblem("2026-02-30", "2026-03-01")).toBe("invalid_from");
    expect(dateRangeProblem("2026-01-01", "2026-13-01")).toBe("invalid_to");
    expect(dateRangeProblem("yesterday", undefined)).toBe("invalid_from");
    expect(dateRangeProblem(undefined, "2026-04-31")).toBe("invalid_to");
  });

  it("plain-English messages name the range", () => {
    expect(dateRangeError("2016-01-01", "2026-01-01", "issue")).toBeNull();
    expect(dateRangeError("2016-01-01", "2026-01-02", "issue")).toBe(
      "The issue date range can be at most 10 years.",
    );
    expect(dateRangeError("2026-05-02", "2026-05-01", "submission")).toBe(
      "The submission date range ends before it starts.",
    );
    expect(dateRangeError("2026-02-30", undefined, "approval")).toBe(
      'The approval "from" date is not a valid date. Use a date like 2027-01-31.',
    );
    expect(dateRangeError(undefined, "x", "expiry")).toBe(
      'The expiry "to" date is not a valid date. Use a date like 2027-01-31.',
    );
  });
});
