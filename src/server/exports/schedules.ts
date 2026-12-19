import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import type { MemberRole } from "@/server/db/schema";
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  RuleViolationError,
  ValidationError,
  databaseError,
} from "@/server/errors";
import { REPORT_SCHEDULE_LIMITS, type ScheduleFrequency } from "@/lib/report-exports/schedules";
import { dbContext, idParam, type OrgActor } from "@/server/training/common";
import { exportParameters, isCsvReportType, type CsvReportType } from "./csv-reports";
import { isReportFileFormat, type ReportFileFormat } from "./requests";
import { exportsErrorFor } from "./service";

/**
 * Scheduled reports (Stage 15.7, design E6 and §4.4). A schedule is a saved staff report export
 * (the four dashboard reports, CSV or PDF, with the SAME validated filters as "Export CSV/PDF")
 * that runs weekly (ISO weekday 1-7) or monthly (day 1-28), in UTC.
 *
 * Nothing here builds a report. The database owns the rules (drizzle/0060):
 *   - app.report_schedule_create / app.report_schedule_change check the role again, the limits
 *     (5 per person, 25 per organization) and write the audit events;
 *   - app.automation_queue_scheduled_reports (called by n8n through the automation API) queues a
 *     normal export AS THE OWNER through the existing queue, limits and request hash - so a
 *     scheduled run and an identical manual export share one active export - and records one
 *     run per schedule and UTC day (UNIQUE(schedule_id, run_on));
 *   - the existing export worker builds the file; app.automation_notify_scheduled_reports tells
 *     the owner in the app. The file is downloaded through the existing download route (fresh
 *     authorization, requester only, 5-minute signed link). No e-mail, no attachment.
 */

type Actor = OrgActor & { role: MemberRole };

export const SCHEDULE_ACTIONS = ["pause", "resume", "delete"] as const;
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];

export const SCHEDULE_FORBIDDEN = "Only coordinators, admins and owners can schedule reports.";
const TOO_MANY = `You can have at most ${REPORT_SCHEDULE_LIMITS.perUser} scheduled reports (${REPORT_SCHEDULE_LIMITS.perOrganization} per organization). Delete one first.`;

const wholeNumber = z.coerce.number({ message: "Choose a day." }).int({ message: "Choose a day." });

/** The schedule part of the form (the report and its filters come from the page). */
export const scheduleTimingSchema = z.discriminatedUnion("frequency", [
  z.object({
    frequency: z.literal("weekly"),
    runDay: wholeNumber.min(1, { message: "Choose a weekday." }).max(7, {
      message: "Choose a weekday.",
    }),
  }),
  z.object({
    frequency: z.literal("monthly"),
    runDay: wholeNumber
      .min(1, { message: "Choose a day from 1 to 28." })
      .max(28, { message: "Choose a day from 1 to 28 (not every month has days 29-31)." }),
  }),
]);
export type ScheduleTiming = z.infer<typeof scheduleTimingSchema>;

export function parseScheduleTiming(input: {
  frequency: unknown;
  runDay: unknown;
}): ScheduleTiming {
  const parsed = scheduleTimingSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ValidationError(
      issue?.path[0] === "frequency" || !issue ? "Choose weekly or monthly." : issue.message,
    );
  }
  return parsed.data;
}

/** Any failure of a schedule call -> a safe AppError (pure; exported for tests). */
export function scheduleErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  switch (databaseError(error)?.code) {
    case "42501":
      return new ForbiddenError("You cannot change this scheduled report.", { cause: error });
    case "53400":
      return new RuleViolationError(TOO_MANY, { cause: error });
    case "22023":
      return new ValidationError("Please check the filters.", { cause: error });
    case "P0002":
      return new NotFoundError("Scheduled report not found.", { cause: error });
    case "23514":
      return new RuleViolationError(
        "The person who created this schedule can no longer export reports.",
        { cause: error },
      );
    default:
      return exportsErrorFor(error);
  }
}

function requireStaff(actor: Actor) {
  if (!hasPermission(actor.role, "reports:view")) throw new ForbiddenError(SCHEDULE_FORBIDDEN);
}

/**
 * Creates a schedule for the report and filters on screen. The filters are validated with the
 * report's strict schema exactly as for a manual export (`exportParameters`), so the stored
 * parameters - and the request hash of every run - are identical to "Export CSV/PDF".
 */
export async function createReportSchedule(
  actor: Actor,
  input: {
    report: unknown;
    format: unknown;
    query: Record<string, unknown>;
    frequency: unknown;
    runDay: unknown;
  },
): Promise<{ scheduleId: string }> {
  requireStaff(actor);
  if (!isCsvReportType(input.report)) throw new ValidationError("Unknown report.");
  if (!isReportFileFormat(input.format)) throw new ValidationError("Unknown file format.");
  const report: CsvReportType = input.report;
  const format: ReportFileFormat = input.format;
  const parameters = exportParameters(report, input.query ?? {});
  const timing = parseScheduleTiming(input);
  try {
    const id = await withDbContext(dbContext(actor), async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT app.report_schedule_create(${actor.org.id}::uuid,
                 ${report}::public.report_export_type, ${format}::public.report_export_format,
                 ${JSON.stringify(parameters)}::jsonb,
                 ${timing.frequency}::public.report_schedule_frequency,
                 ${timing.runDay}::smallint) AS id`,
      );
      return rows[0]?.id;
    });
    if (!id) throw new NotFoundError();
    return { scheduleId: id };
  } catch (error) {
    throw scheduleErrorFor(error);
  }
}

export interface ReportScheduleItem {
  scheduleId: string;
  report: CsvReportType;
  format: ReportFileFormat;
  frequency: ScheduleFrequency;
  runDay: number;
  status: "active" | "paused";
  pausedReason: "by_user" | "permission_lost" | null;
  /** YYYY-MM-DD (UTC). */
  nextRunOn: string;
  lastQueuedAt: Date | null;
  /** Number of filters (their values are not shown in the list). */
  filterCount: number;
  mine: boolean;
}

const DEFAULT_FILTER_VALUES = new Set(["all"]);

/** A row of report_schedules -> list item (pure; exported for tests). */
export function toScheduleItem(r: Record<string, unknown>, userId: string): ReportScheduleItem {
  const report = r.report_type;
  const format = r.format;
  const frequency = r.frequency;
  const status = r.status;
  if (
    !isCsvReportType(report) ||
    !isReportFileFormat(format) ||
    (frequency !== "weekly" && frequency !== "monthly") ||
    (status !== "active" && status !== "paused")
  ) {
    throw new Error("Unexpected schedule row");
  }
  const parameters =
    r.parameters && typeof r.parameters === "object"
      ? (r.parameters as Record<string, unknown>)
      : {};
  const pausedReason = r.paused_reason;
  return {
    scheduleId: String(r.id),
    report,
    format,
    frequency,
    runDay: Number(r.run_day),
    status,
    pausedReason:
      pausedReason === "by_user" || pausedReason === "permission_lost" ? pausedReason : null,
    nextRunOn: String(r.next_run_on),
    lastQueuedAt: r.last_queued_at ? new Date(r.last_queued_at as string | Date) : null,
    filterCount: Object.entries(parameters).filter(
      ([k, v]) => k !== "sort" && !DEFAULT_FILTER_VALUES.has(String(v)),
    ).length,
    mine: String(r.owner_user_id) === userId,
  };
}

/**
 * The schedules the session may see (RLS, drizzle/0060): its own, and for owners and admins
 * every schedule of the organization. Metadata only.
 */
export async function listReportSchedules(actor: Actor): Promise<ReportScheduleItem[]> {
  requireStaff(actor);
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const { rows } = await tx.execute<Record<string, unknown>>(
        sql`SELECT s.id, s.owner_user_id, s.report_type::text AS report_type,
                   s.format::text AS format, s.parameters, s.frequency::text AS frequency,
                   s.run_day, s.status, s.paused_reason, s.next_run_on::text AS next_run_on,
                   s.last_queued_at
              FROM public.report_schedules s
             WHERE s.organization_id = ${actor.org.id}::uuid
             ORDER BY (s.owner_user_id = ${actor.user.id}::uuid) DESC, s.created_at, s.id
             LIMIT ${REPORT_SCHEDULE_LIMITS.perOrganization}`,
      );
      return rows.map((r) => toScheduleItem(r, actor.user.id));
    });
  } catch (error) {
    throw scheduleErrorFor(error);
  }
}

/** Pause, resume or delete (the database decides who may: the owner, or an owner/admin). */
export async function changeReportSchedule(
  actor: Actor,
  scheduleId: unknown,
  action: unknown,
): Promise<void> {
  requireStaff(actor);
  if (typeof scheduleId !== "string" || !idParam.safeParse(scheduleId).success) {
    throw new NotFoundError("Scheduled report not found.");
  }
  if (typeof action !== "string" || !(SCHEDULE_ACTIONS as readonly string[]).includes(action)) {
    throw new ValidationError("Unknown action.");
  }
  try {
    await withDbContext(dbContext(actor), (tx) =>
      tx.execute(
        sql`SELECT app.report_schedule_change(${actor.org.id}::uuid, ${scheduleId}::uuid,
                 ${action}::text)`,
      ),
    );
  } catch (error) {
    throw scheduleErrorFor(error);
  }
}
