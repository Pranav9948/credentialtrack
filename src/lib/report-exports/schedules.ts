/**
 * Scheduled reports (Stage 15.7): shared vocabulary for the server and the pages. No imports
 * (pure). The database (drizzle/0060) enforces the same rules: weekly = ISO weekday 1-7,
 * monthly = day 1-28, at most 5 schedules per person and 25 per organization.
 */

export const SCHEDULE_FREQUENCIES = ["weekly", "monthly"] as const;
export type ScheduleFrequency = (typeof SCHEDULE_FREQUENCIES)[number];

export const REPORT_SCHEDULE_LIMITS = { perUser: 5, perOrganization: 25 } as const;

/** ISO weekday order: 1 = Monday ... 7 = Sunday. */
export const WEEKDAY_NAMES = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

/** "Every Monday" / "Monthly on day 3" (UTC). */
export function describeTiming(frequency: ScheduleFrequency, runDay: number): string {
  return frequency === "weekly"
    ? `Every ${WEEKDAY_NAMES[runDay - 1] ?? "week"}`
    : `Monthly on day ${runDay}`;
}
