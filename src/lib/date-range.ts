/**
 * Report date ranges (Stage 12.3, design §6): ONE rule for the server, the page parser and the
 * browser. Pure string arithmetic on "YYYY-MM-DD" calendar days - no Date objects in local time,
 * so there is never a timezone shift.
 *
 * A range is valid when:
 *   - each end is a real calendar day "YYYY-MM-DD" between 1900 and 2999;
 *   - the start is not after the end;
 *   - the end is at most 10 calendar years after the start (2016-03-15 -> 2026-03-15 is allowed,
 *     2026-03-16 is not; from 29 February the limit is 28 February ten years later when that year
 *     has no 29 February).
 * Either end may be left empty (an open range is never "too wide").
 */

export const MAX_RANGE_YEARS = 10;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysIn = (y: number, m: number) =>
  [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

/** Whether `v` is a real calendar day "YYYY-MM-DD" in 1900-2999. */
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = DATE.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return y >= 1900 && y <= 2999 && mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo);
}

/** The same calendar day `years` later (or earlier); 29 February becomes 28 February if needed. */
export function addYears(date: string, years: number): string {
  const m = DATE.exec(date);
  if (!m) throw new Error("addYears: not a YYYY-MM-DD date");
  const y = Number(m[1]) + years;
  const mo = Number(m[2]);
  const d = Math.min(Number(m[3]), daysIn(y, mo));
  return `${String(y).padStart(4, "0")}-${m[2]}-${String(d).padStart(2, "0")}`;
}

export type DateRangeProblem = "invalid_from" | "invalid_to" | "backwards" | "too_wide";

/** What is wrong with a range, or null when it is fine (empty ends are fine). */
export function dateRangeProblem(
  from: string | null | undefined,
  to: string | null | undefined,
): DateRangeProblem | null {
  const f = from || undefined;
  const t = to || undefined;
  if (f !== undefined && !isCalendarDate(f)) return "invalid_from";
  if (t !== undefined && !isCalendarDate(t)) return "invalid_to";
  if (f === undefined || t === undefined) return null;
  if (f > t) return "backwards";
  if (t > addYears(f, MAX_RANGE_YEARS)) return "too_wide";
  return null;
}

/**
 * The message for a range ("issue", "expiry", "submission", "approval"), or null when it is
 * fine. Plain sentences for the page, the browser and validation errors.
 */
export function dateRangeError(
  from: string | null | undefined,
  to: string | null | undefined,
  name: string,
): string | null {
  switch (dateRangeProblem(from, to)) {
    case null:
      return null;
    case "invalid_from":
      return `The ${name} "from" date is not a valid date. Use a date like 2027-01-31.`;
    case "invalid_to":
      return `The ${name} "to" date is not a valid date. Use a date like 2027-01-31.`;
    case "backwards":
      return `The ${name} date range ends before it starts.`;
    case "too_wide":
      return `The ${name} date range can be at most ${MAX_RANGE_YEARS} years.`;
  }
}
