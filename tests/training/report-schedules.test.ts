import { describe, expect, it } from "vitest";
import { describeTiming, WEEKDAY_NAMES } from "@/lib/report-exports/schedules";
import {
  ForbiddenError,
  NotFoundError,
  RuleViolationError,
  UnavailableError,
  ValidationError,
} from "@/server/errors";
import {
  createReportSchedule,
  changeReportSchedule,
  listReportSchedules,
  parseScheduleTiming,
  scheduleErrorFor,
  toScheduleItem,
} from "@/server/exports/schedules";
import { notificationHref } from "@/server/training/notifications";

/** Stage 15.7: the pure parts of the schedule service (no database). */
const pg = (code: string) => Object.assign(new Error("db"), { code });
const ORG = { id: "00000000-0000-4000-8000-000000000001", slug: "acme" };
const learner = {
  user: { id: "00000000-0000-4000-8000-000000000002" },
  org: ORG,
  role: "learner" as const,
};
const assessor = { ...learner, role: "assessor" as const };

describe("schedule timing (UTC)", () => {
  it.each([
    [
      { frequency: "weekly", runDay: "1" },
      { frequency: "weekly", runDay: 1 },
    ],
    [
      { frequency: "weekly", runDay: 7 },
      { frequency: "weekly", runDay: 7 },
    ],
    [
      { frequency: "monthly", runDay: "28" },
      { frequency: "monthly", runDay: 28 },
    ],
    [
      { frequency: "monthly", runDay: 1 },
      { frequency: "monthly", runDay: 1 },
    ],
  ])("accepts %j", (input, expected) => {
    expect(parseScheduleTiming(input)).toEqual(expected);
  });

  it.each([
    [{ frequency: "weekly", runDay: 0 }, "Choose a weekday."],
    [{ frequency: "weekly", runDay: 8 }, "Choose a weekday."],
    [{ frequency: "monthly", runDay: 29 }, "not every month"],
    [{ frequency: "monthly", runDay: 0 }, "Choose a day from 1 to 28."],
    [{ frequency: "monthly", runDay: "2.5" }, "Choose a day."],
    [{ frequency: "monthly", runDay: undefined }, "Choose a day."],
    [{ frequency: "daily", runDay: 1 }, "Choose weekly or monthly."],
    [{ frequency: undefined, runDay: 1 }, "Choose weekly or monthly."],
  ])("refuses %j", (input, message) => {
    let error: unknown;
    try {
      parseScheduleTiming(input);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain(message);
  });

  it("describes the timing in plain words", () => {
    expect(describeTiming("weekly", 1)).toBe("Every Monday");
    expect(describeTiming("weekly", 7)).toBe("Every Sunday");
    expect(describeTiming("monthly", 28)).toBe("Monthly on day 28");
    expect(WEEKDAY_NAMES).toHaveLength(7);
  });
});

describe("schedule errors", () => {
  it.each([
    ["42501", ForbiddenError],
    ["53400", RuleViolationError],
    ["22023", ValidationError],
    ["P0002", NotFoundError],
    ["23514", RuleViolationError],
    ["57P01", UnavailableError],
  ])("maps SQLSTATE %s", (code, type) => {
    const mapped = scheduleErrorFor(pg(code));
    expect(mapped).toBeInstanceOf(type);
    expect(mapped.message).not.toContain("db");
  });

  it("the limit message names the limits", () => {
    expect(scheduleErrorFor(pg("53400")).message).toContain("at most 5");
  });
});

describe("schedule rows", () => {
  const row = {
    id: "s1",
    owner_user_id: "u1",
    report_type: "certificates",
    format: "pdf",
    parameters: { status: "expiring_30", sort: "expires_asc", program: "p1" },
    frequency: "monthly",
    run_day: 3,
    status: "paused",
    paused_reason: "permission_lost",
    next_run_on: "2027-01-03",
    last_queued_at: null,
  };
  it("maps metadata only (filter values are counted, not shown)", () => {
    expect(toScheduleItem(row, "u1")).toEqual({
      scheduleId: "s1",
      report: "certificates",
      format: "pdf",
      frequency: "monthly",
      runDay: 3,
      status: "paused",
      pausedReason: "permission_lost",
      nextRunOn: "2027-01-03",
      lastQueuedAt: null,
      filterCount: 2,
      mine: true,
    });
    expect(toScheduleItem({ ...row, parameters: { status: "all" } }, "u2")).toMatchObject({
      filterCount: 0,
      mine: false,
    });
  });
  it.each([
    { report_type: "evidence_pack" },
    { format: "zip" },
    { frequency: "daily" },
    { status: "x" },
  ])("refuses an unexpected row %j", (over) => {
    expect(() => toScheduleItem({ ...row, ...over }, "u1")).toThrow("Unexpected schedule row");
  });
});

describe("permissions before any database work", () => {
  it.each([learner, assessor])("refuses $role", async (who) => {
    await expect(listReportSchedules(who)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      createReportSchedule(who, {
        report: "completion",
        format: "csv",
        query: {},
        frequency: "weekly",
        runDay: 1,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(changeReportSchedule(who, ORG.id, "pause")).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("refuses bad ids, actions, reports and formats", async () => {
    const coord = { ...learner, role: "coordinator" as const };
    await expect(changeReportSchedule(coord, "nope", "pause")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(changeReportSchedule(coord, ORG.id, "drop")).rejects.toBeInstanceOf(
      ValidationError,
    );
    for (const bad of [{ report: "my_report" }, { report: "evidence_pack" }, { format: "zip" }]) {
      await expect(
        createReportSchedule(coord, {
          report: "completion",
          format: "csv",
          query: {},
          frequency: "weekly",
          runDay: 1,
          ...bad,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });
});

describe("scheduled-report notices", () => {
  it("lead to the exports page (the file is downloaded there)", () => {
    expect(notificationHref("acme", { kind: "scheduled_report", requestId: null })).toBe(
      "/org/acme/reports/exports",
    );
  });
});
