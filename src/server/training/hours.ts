import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  HOUR_ENTRY_STATUSES,
  auditEvents,
  cohorts,
  enrollments,
  hourEntries,
  users,
  type HourEntryStatus,
} from "@/server/db/schema";
import { ForbiddenError, NotFoundError, RuleViolationError } from "@/server/errors";
import { dbContext, optionalText, type OrgActor } from "./common";

/**
 * Hour entries (Stage 6.7): training time a learner logs against their own enrollment.
 *
 * - Learners (hours:submit-own) log hours (INSERT, checked by RLS + the guard trigger), and edit
 *   or withdraw their own SUBMITTED entries through app.hours_edit / app.hours_withdraw.
 * - Staff (hours:approve) approve or reject through app.hours_review - never their own entries.
 * - The app role cannot UPDATE hour_entries at all: every change goes through those security-
 *   definer functions, which take locks in the documented order (cohort -> enrollment -> entry;
 *   review: entry only) and write the audit events. See drizzle/0009_hour_entries.sql.
 * - Totals are calculated, never stored: approvedMinutes = approved entries, pendingMinutes =
 *   submitted entries only.
 */

export interface HourEntry {
  id: string;
  enrollmentId: string;
  learnerUserId: string;
  activityDate: string;
  minutes: number;
  description: string;
  status: HourEntryStatus;
  reviewNote: string | null;
  reviewedAt: Date | null;
  reviewedByUserId: string | null;
  withdrawnAt: Date | null;
  submittedAt: Date;
  updatedAt: Date;
}

/** Staff view: with the learner's details while they are still a member (else null). */
export interface StaffHourEntry extends HourEntry {
  learner: { id: string; name: string; email: string | null } | null;
}

export interface HourTotals {
  approvedMinutes: number;
  pendingMinutes: number;
}

// ------------------------------------------------------------------------- validation

const CONTROL_CHARS_EXCEPT_NEWLINES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const activityDate = z.iso.date({ message: "Activity date must be a date (YYYY-MM-DD)." });
const minutes = z
  .number({ message: "Minutes must be a whole number." })
  .int({ message: "Minutes must be a whole number." })
  .min(1, { message: "Minutes must be at least 1." })
  .max(720, { message: "Minutes must be at most 720 (12 hours)." });
const description = z
  .string({ message: "Please describe the activity." })
  .trim()
  .min(1, { message: "Please describe the activity." })
  .max(1000, { message: "Description must be 1000 characters or fewer." })
  .refine((v) => !CONTROL_CHARS_EXCEPT_NEWLINES.test(v), {
    message: "Description contains invalid characters.",
  });

export const logHoursSchema = z.object({ activityDate, minutes, description }).strict();
export const editHoursSchema = z
  .object({
    activityDate: activityDate.optional(),
    minutes: minutes.optional(),
    description: description.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "Nothing to change." });
export const approveSchema = z
  .object({ note: optionalText(1000, "Note", true).optional() })
  .strict();
export const rejectSchema = z
  .object({
    note: z
      .string({ message: "Please give a reason." })
      .trim()
      .min(1, { message: "Please give a reason." })
      .max(1000, { message: "Note must be 1000 characters or fewer." })
      .refine((v) => !CONTROL_CHARS_EXCEPT_NEWLINES.test(v), {
        message: "Note contains invalid characters.",
      }),
  })
  .strict();
export const hoursListQuerySchema = z
  .object({
    status: z
      .enum(HOUR_ENTRY_STATUSES, {
        message: "Status must be submitted, approved, rejected or withdrawn.",
      })
      .optional(),
  })
  .strict();

export type LogHoursInput = z.infer<typeof logHoursSchema>;
export type EditHoursInput = z.infer<typeof editHoursSchema>;

const entryNotFound = () => new NotFoundError("Hour entry not found.");
const enrollmentNotFound = () => new NotFoundError("Enrollment not found.");
const NOT_LOGGABLE = "Hours can only be logged for active enrollments in active cohorts.";
const BAD_DATE = "The activity date must be within the cohort dates and not in the future.";

// ------------------------------------------------------------------------------ helpers

const entryColumns = {
  id: hourEntries.id,
  enrollmentId: hourEntries.enrollmentId,
  learnerUserId: hourEntries.learnerUserId,
  activityDate: hourEntries.activityDate,
  minutes: hourEntries.minutes,
  description: hourEntries.description,
  status: hourEntries.status,
  reviewNote: hourEntries.reviewNote,
  reviewedAt: hourEntries.reviewedAt,
  reviewedByUserId: hourEntries.reviewedByUserId,
  withdrawnAt: hourEntries.withdrawnAt,
  submittedAt: hourEntries.createdAt,
  updatedAt: hourEntries.updatedAt,
};

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

export function totalsOf(entries: { status: HourEntryStatus; minutes: number }[]): HourTotals {
  let approvedMinutes = 0;
  let pendingMinutes = 0;
  for (const e of entries) {
    if (e.status === "approved") approvedMinutes += e.minutes;
    else if (e.status === "submitted") pendingMinutes += e.minutes; // pending = submitted only
  }
  return { approvedMinutes, pendingMinutes };
}

function selectStaff(tx: Tx) {
  return tx
    .select({ ...entryColumns, lId: users.id, lName: users.name, lEmail: users.email })
    .from(hourEntries)
    .leftJoin(users, eq(users.id, hourEntries.learnerUserId));
}

function toStaff(
  row: Awaited<ReturnType<ReturnType<typeof selectStaff>["limit"]>>[number],
): StaffHourEntry {
  const { lId, lName, lEmail, ...entry } = row;
  return { ...entry, learner: lId ? { id: lId, name: lName ?? "", email: lEmail } : null };
}

/** UTC date + 1 day (organizations have no time zone yet; matches the database rule). */
function latestAllowedDate(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

async function callFunction(tx: Tx, query: ReturnType<typeof sql>): Promise<string | null> {
  const result = await tx.execute<{ id: string | null }>(query);
  return result.rows[0]?.id ?? null;
}

// ------------------------------------------------------------------------- learners

async function assertOwnVisibleEnrollment(tx: Tx, actor: OrgActor, enrollmentId: string) {
  const result = await tx.execute<{ ok: boolean }>(
    sql`SELECT app.learner_can_view_hours(${actor.org.id}::uuid, ${enrollmentId}::uuid) AS ok`,
  );
  // Not the caller's enrollment, another organization's, or from an earlier membership: 404.
  if (!result.rows[0]?.ok) throw enrollmentNotFound();
}

/** The learner's own entries for one enrollment of their current membership, plus totals. */
export async function listMyHours(
  actor: OrgActor,
  enrollmentId: string,
): Promise<{ entries: HourEntry[]; totals: HourTotals }> {
  return withDbContext(dbContext(actor), async (tx) => {
    await assertOwnVisibleEnrollment(tx, actor, enrollmentId);
    const entries = await tx
      .select(entryColumns)
      .from(hourEntries)
      .where(
        and(
          eq(hourEntries.organizationId, actor.org.id),
          eq(hourEntries.enrollmentId, enrollmentId),
          eq(hourEntries.learnerUserId, actor.user.id),
        ),
      )
      .orderBy(asc(hourEntries.activityDate), asc(hourEntries.createdAt));
    return { entries, totals: totalsOf(entries) };
  });
}

export async function logHours(
  actor: OrgActor,
  enrollmentId: string,
  input: LogHoursInput,
): Promise<HourEntry> {
  return withDbContext(dbContext(actor), async (tx) => {
    await assertOwnVisibleEnrollment(tx, actor, enrollmentId);
    // Clear messages first; the guard re-checks everything under lock.
    const [ctx] = await tx
      .select({
        enrollmentStatus: enrollments.status,
        cohortStatus: cohorts.status,
        start: cohorts.startDate,
        end: cohorts.endDate,
      })
      .from(enrollments)
      .leftJoin(
        cohorts,
        and(
          eq(cohorts.organizationId, enrollments.organizationId),
          eq(cohorts.id, enrollments.cohortId),
        ),
      )
      .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.organizationId, actor.org.id)))
      .limit(1);
    if (!ctx || ctx.enrollmentStatus !== "active" || ctx.cohortStatus !== "active") {
      throw new RuleViolationError(NOT_LOGGABLE);
    }
    const latest = ctx.end && ctx.end < latestAllowedDate() ? ctx.end : latestAllowedDate();
    if ((ctx.start && input.activityDate < ctx.start) || input.activityDate > latest) {
      throw new RuleViolationError(BAD_DATE, { fieldErrors: { activityDate: BAD_DATE } });
    }

    const [entry] = await tx
      .insert(hourEntries)
      .values({
        organizationId: actor.org.id,
        enrollmentId,
        learnerUserId: actor.user.id,
        activityDate: input.activityDate,
        minutes: input.minutes,
        description: input.description,
      })
      .returning(entryColumns);
    // Never the description: it may contain personal details.
    await tx.insert(auditEvents).values({
      organizationId: actor.org.id,
      actorUserId: actor.user.id,
      action: "hours.submitted",
      targetType: "hour_entry",
      targetId: entry.id,
      details: {
        entryId: entry.id,
        enrollmentId,
        learnerUserId: actor.user.id,
        minutes: entry.minutes,
      },
    });
    return entry;
  });
}

async function readOwnEntry(tx: Tx, actor: OrgActor, entryId: string): Promise<HourEntry> {
  const [entry] = await tx
    .select(entryColumns)
    .from(hourEntries)
    .where(
      and(
        eq(hourEntries.id, entryId),
        eq(hourEntries.organizationId, actor.org.id),
        eq(hourEntries.learnerUserId, actor.user.id),
      ),
    )
    .limit(1);
  if (!entry) throw entryNotFound();
  return entry;
}

/** Learner edits their own submitted entry (app.hours_edit: locks cohort -> enrollment -> entry). */
export async function editMyHours(
  actor: OrgActor,
  entryId: string,
  input: EditHoursInput,
): Promise<HourEntry> {
  return withDbContext(dbContext(actor), async (tx) => {
    const id = await callFunction(
      tx,
      sql`SELECT app.hours_edit(${actor.org.id}::uuid, ${entryId}::uuid,
            ${input.activityDate ?? null}::date, ${input.minutes ?? null}::integer,
            ${input.description ?? null}::text) AS id`,
    );
    if (!id) throw entryNotFound();
    return readOwnEntry(tx, actor, id);
  });
}

/** Learner withdraws their own submitted entry (app.hours_withdraw). */
export async function withdrawMyHours(actor: OrgActor, entryId: string): Promise<HourEntry> {
  return withDbContext(dbContext(actor), async (tx) => {
    const id = await callFunction(
      tx,
      sql`SELECT app.hours_withdraw(${actor.org.id}::uuid, ${entryId}::uuid) AS id`,
    );
    if (!id) throw entryNotFound();
    return readOwnEntry(tx, actor, id);
  });
}

// ---------------------------------------------------------------------------- staff

export async function listEnrollmentHours(
  actor: OrgActor,
  enrollmentId: string,
  status?: HourEntryStatus,
): Promise<{ entries: StaffHourEntry[]; totals: HourTotals }> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [enrollment] = await tx
      .select({ id: enrollments.id })
      .from(enrollments)
      .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.organizationId, actor.org.id)))
      .limit(1);
    if (!enrollment) throw enrollmentNotFound();
    const rows = await selectStaff(tx)
      .where(
        and(
          eq(hourEntries.organizationId, actor.org.id),
          eq(hourEntries.enrollmentId, enrollmentId),
        ),
      )
      .orderBy(asc(hourEntries.activityDate), asc(hourEntries.createdAt));
    const all = rows.map(toStaff);
    // Totals always cover the whole enrollment; the filter only narrows the list.
    return {
      entries: status ? all.filter((e) => e.status === status) : all,
      totals: totalsOf(all),
    };
  });
}

/** Review queue for a cohort (default: submitted), oldest first. */
export async function listCohortHours(
  actor: OrgActor,
  cohortId: string,
  status: HourEntryStatus = "submitted",
): Promise<StaffHourEntry[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [cohort] = await tx
      .select({ id: cohorts.id })
      .from(cohorts)
      .where(and(eq(cohorts.id, cohortId), eq(cohorts.organizationId, actor.org.id)))
      .limit(1);
    if (!cohort) throw new NotFoundError("Cohort not found.");
    const rows = await selectStaff(tx)
      .innerJoin(
        enrollments,
        and(
          eq(enrollments.organizationId, hourEntries.organizationId),
          eq(enrollments.id, hourEntries.enrollmentId),
        ),
      )
      .where(
        and(
          eq(hourEntries.organizationId, actor.org.id),
          eq(enrollments.cohortId, cohortId),
          eq(hourEntries.status, status),
        ),
      )
      .orderBy(asc(hourEntries.createdAt), asc(hourEntries.id));
    return rows.map(toStaff);
  });
}

export async function getHourEntry(actor: OrgActor, entryId: string): Promise<StaffHourEntry> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [row] = await selectStaff(tx)
      .where(and(eq(hourEntries.id, entryId), eq(hourEntries.organizationId, actor.org.id)))
      .limit(1);
    if (!row) throw entryNotFound();
    return toStaff(row);
  });
}

/** Staff approve or reject (app.hours_review: locks the entry only; refuses self-review). */
export async function reviewHours(
  actor: OrgActor,
  entryId: string,
  decision: "approved" | "rejected",
  note: string | null,
): Promise<StaffHourEntry> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [entry] = await tx
      .select({ learnerUserId: hourEntries.learnerUserId })
      .from(hourEntries)
      .where(and(eq(hourEntries.id, entryId), eq(hourEntries.organizationId, actor.org.id)))
      .limit(1);
    if (!entry) throw entryNotFound();
    // Clear message; the database refuses self-review again (function, guard and CHECK).
    if (entry.learnerUserId === actor.user.id) {
      throw new ForbiddenError("You cannot review your own hours.");
    }
    const id = await callFunction(
      tx,
      sql`SELECT app.hours_review(${actor.org.id}::uuid, ${entryId}::uuid,
            ${decision}::public.hour_entry_status, ${note}::text) AS id`,
    );
    if (!id) throw entryNotFound();
    const [row] = await selectStaff(tx)
      .where(and(eq(hourEntries.id, id), eq(hourEntries.organizationId, actor.org.id)))
      .limit(1);
    if (!row) throw entryNotFound();
    return toStaff(row);
  });
}
