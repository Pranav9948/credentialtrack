import "server-only";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import {
  HOUR_CATEGORIES,
  HOUR_ENTRY_STATUSES,
  auditEvents,
  cohortTrainers,
  cohorts,
  enrollments,
  hourEntries,
  users,
  type HourCategory,
  type HourEntryStatus,
} from "@/server/db/schema";
import { ForbiddenError, NotFoundError, RuleViolationError } from "@/server/errors";
import { dbContext, idParam, optionalText, type OrgActor } from "./common";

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
  category: HourCategory;
  status: HourEntryStatus;
  reviewNote: string | null;
  reviewedAt: Date | null;
  reviewedByUserId: string | null;
  withdrawnAt: Date | null;
  /** Stage 10.4: the reviewer the entry was routed to (stored; see StaffHourEntry.reviewer). */
  assignedReviewerUserId: string | null;
  /** Stage 10.5: an approval taken back (the approval itself stays as history). */
  revokedAt: Date | null;
  revokedByUserId: string | null;
  revocationReason: string | null;
  submittedAt: Date;
  updatedAt: Date;
}

/** Staff view: with the learner's details while they are still a member (else null). */
export interface StaffHourEntry extends HourEntry {
  learner: { id: string; name: string; email: string | null } | null;
  /**
   * Stage 10.4: the EFFECTIVE assigned reviewer - only while that person is still an active
   * trainer of the entry's cohort; otherwise null (shown as "Unassigned").
   */
  reviewer: { id: string; name: string } | null;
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

/** Stage 10.2. Optional when logging (default "other"); changeable while submitted. */
const category = z.enum(HOUR_CATEGORIES, { message: "Choose a valid category." });

export const logHoursSchema = z
  .object({
    activityDate,
    minutes,
    description,
    category: category.default("other"),
    /** Stage 10.4: optional; must be an active trainer of the cohort (checked by the database). */
    reviewerUserId: idParam.nullable().optional(),
  })
  .strict();
export const editHoursSchema = z
  .object({
    activityDate: activityDate.optional(),
    minutes: minutes.optional(),
    description: description.optional(),
    category: category.optional(),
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
        message: "Status must be submitted, approved, rejected, withdrawn or revoked.",
      })
      .optional(),
    /** Stage 10.4: only entries whose effective reviewer is the caller. */
    assigned: z.literal("me", { message: 'assigned can only be "me".' }).optional(),
  })
  .strict();

/** Stage 10.5: revoking an approval needs a reason. */
export const revokeApprovalSchema = z
  .object({
    reason: z
      .string({ message: "Please give a reason." })
      .trim()
      .min(1, { message: "Please give a reason." })
      .max(1000, { message: "Reason must be 1000 characters or fewer." })
      .refine((v) => !CONTROL_CHARS_EXCEPT_NEWLINES.test(v), {
        message: "Reason contains invalid characters.",
      }),
  })
  .strict();

/** Stage 10.4: (re)assign the reviewer of a submitted entry; null = unassigned. */
export const assignReviewerSchema = z.object({ reviewerUserId: idParam.nullable() }).strict();

/** Input shape (category optional: "other" when not given). */
export type LogHoursInput = z.input<typeof logHoursSchema>;
export type EditHoursInput = z.infer<typeof editHoursSchema>;

const entryNotFound = () => new NotFoundError("Hour entry not found.");
const enrollmentNotFound = () => new NotFoundError("Enrollment not found.");
const NOT_LOGGABLE = "Hours can only be logged for active enrollments in active cohorts.";
const BAD_DATE = "The activity date must be within the cohort dates and not in the future.";
const NOT_TRAINER = "You can only review hours for cohorts where you are an assigned trainer.";

// ------------------------------------------------------------------------------ helpers

const entryColumns = {
  id: hourEntries.id,
  enrollmentId: hourEntries.enrollmentId,
  learnerUserId: hourEntries.learnerUserId,
  activityDate: hourEntries.activityDate,
  minutes: hourEntries.minutes,
  description: hourEntries.description,
  category: hourEntries.category,
  status: hourEntries.status,
  reviewNote: hourEntries.reviewNote,
  reviewedAt: hourEntries.reviewedAt,
  reviewedByUserId: hourEntries.reviewedByUserId,
  withdrawnAt: hourEntries.withdrawnAt,
  assignedReviewerUserId: hourEntries.assignedReviewerUserId,
  revokedAt: hourEntries.revokedAt,
  revokedByUserId: hourEntries.revokedByUserId,
  revocationReason: hourEntries.revocationReason,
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

const reviewerUser = alias(users, "reviewer_user");

/**
 * Staff rows: the entry, its learner, and its EFFECTIVE reviewer (the assigned user only while
 * they have an active trainer assignment on the entry's cohort).
 */
function selectStaff(tx: Tx) {
  return tx
    .select({
      ...entryColumns,
      lId: users.id,
      lName: users.name,
      lEmail: users.email,
      rId: cohortTrainers.userId,
      rName: reviewerUser.name,
    })
    .from(hourEntries)
    .innerJoin(
      enrollments,
      and(
        eq(enrollments.organizationId, hourEntries.organizationId),
        eq(enrollments.id, hourEntries.enrollmentId),
      ),
    )
    .leftJoin(users, eq(users.id, hourEntries.learnerUserId))
    .leftJoin(
      cohortTrainers,
      and(
        eq(cohortTrainers.organizationId, hourEntries.organizationId),
        eq(cohortTrainers.cohortId, enrollments.cohortId),
        eq(cohortTrainers.userId, hourEntries.assignedReviewerUserId),
        eq(cohortTrainers.status, "active"),
      ),
    )
    .leftJoin(reviewerUser, eq(reviewerUser.id, cohortTrainers.userId));
}

function toStaff(
  row: Awaited<ReturnType<ReturnType<typeof selectStaff>["limit"]>>[number],
): StaffHourEntry {
  const { lId, lName, lEmail, rId, rName, ...entry } = row;
  return {
    ...entry,
    learner: lId ? { id: lId, name: lName ?? "", email: lEmail } : null,
    reviewer: rId ? { id: rId, name: rName ?? "" } : null,
  };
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
        category: input.category ?? "other",
        assignedReviewerUserId: input.reviewerUserId ?? null,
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
        category: entry.category,
        reviewerUserId: entry.assignedReviewerUserId,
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
            ${input.description ?? null}::text,
            ${input.category ?? null}::public.hour_category) AS id`,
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

/**
 * Review queue for a cohort (default: submitted), oldest first. assignedToMe (Stage 10.4): only
 * entries whose EFFECTIVE reviewer is the caller.
 */
export async function listCohortHours(
  actor: OrgActor,
  cohortId: string,
  status: HourEntryStatus = "submitted",
  options: { assignedToMe?: boolean } = {},
): Promise<StaffHourEntry[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [cohort] = await tx
      .select({ id: cohorts.id })
      .from(cohorts)
      .where(and(eq(cohorts.id, cohortId), eq(cohorts.organizationId, actor.org.id)))
      .limit(1);
    if (!cohort) throw new NotFoundError("Cohort not found.");
    const rows = await selectStaff(tx)
      .where(
        and(
          eq(hourEntries.organizationId, actor.org.id),
          eq(enrollments.cohortId, cohortId),
          eq(hourEntries.status, status),
          options.assignedToMe ? eq(cohortTrainers.userId, actor.user.id) : undefined,
        ),
      )
      .orderBy(asc(hourEntries.createdAt), asc(hourEntries.id));
    return rows.map(toStaff);
  });
}

// ---------------------------------------------------------- review queue (Stage 10.8)

export const REVIEW_QUEUE_SORTS = [
  "submitted",
  "activity",
  "status",
  "category",
  "reviewer",
] as const;
export type ReviewQueueSort = (typeof REVIEW_QUEUE_SORTS)[number];
export const REVIEW_QUEUE_STATUSES = [...HOUR_ENTRY_STATUSES, "all"] as const;
/** Default page size (the review page always uses it). */
export const REVIEW_QUEUE_PAGE_SIZE = 50;
/** Largest page size a client may ask for (API `pageSize`, Stage 10.8). */
export const REVIEW_QUEUE_MAX_PAGE_SIZE = 100;

const blankToUndefined = (v: unknown) => (v === "" ? undefined : v);

/**
 * Review queue filters and sorting (query string). Blank means "default"; anything else that is
 * not exactly an allowed value is refused (never passed to SQL).
 */
export const reviewQueueQuerySchema = z
  .object({
    status: z.preprocess(
      blankToUndefined,
      z.enum(REVIEW_QUEUE_STATUSES, { message: "Choose a valid status." }).default("submitted"),
    ),
    category: z.preprocess(
      blankToUndefined,
      z.enum(HOUR_CATEGORIES, { message: "Choose a valid category." }).optional(),
    ),
    /** Stage 10.4 rule: entries whose EFFECTIVE reviewer is the caller. */
    assigned: z.preprocess(
      blankToUndefined,
      z.literal("me", { message: 'Assigned can only be "me".' }).optional(),
    ),
    sort: z.preprocess(
      blankToUndefined,
      z.enum(REVIEW_QUEUE_SORTS, { message: "Choose a valid sort order." }).default("submitted"),
    ),
    dir: z.preprocess(
      blankToUndefined,
      z.enum(["asc", "desc"], { message: "Direction must be asc or desc." }).default("asc"),
    ),
    page: z.preprocess(
      blankToUndefined,
      z.coerce
        .number({ message: "Page must be a number." })
        .int({ message: "Page must be a whole number." })
        .min(1, { message: "Page must be 1 or more." })
        .max(1000, { message: "Page must be 1000 or less." })
        .default(1),
    ),
    /** Entries per page: 1 to REVIEW_QUEUE_MAX_PAGE_SIZE (default REVIEW_QUEUE_PAGE_SIZE). */
    pageSize: z.preprocess(
      blankToUndefined,
      z.coerce
        .number({ message: "Page size must be a number." })
        .int({ message: "Page size must be a whole number." })
        .min(1, { message: "Page size must be 1 or more." })
        .max(REVIEW_QUEUE_MAX_PAGE_SIZE, {
          message: `Page size must be ${REVIEW_QUEUE_MAX_PAGE_SIZE} or less.`,
        })
        .default(REVIEW_QUEUE_PAGE_SIZE),
    ),
  })
  .strict();
export type ReviewQueueQuery = z.infer<typeof reviewQueueQuerySchema>;

export interface ReviewQueuePage {
  entries: StaffHourEntry[];
  query: ReviewQueueQuery;
  page: number;
  pageSize: number;
  hasNext: boolean;
  hasPrevious: boolean;
}

/**
 * One page of a cohort's hours for review: filtered, sorted and paged IN THE DATABASE (never the
 * whole queue). Staff with hours:approve only; RLS applies as always. Order: the chosen field,
 * then submission time, then id - deterministic. Approving/rejecting stays one entry at a time
 * (reviewHours); this only lists.
 */
export async function listReviewQueue(
  // The page passes its OrgAccess; the API its verified user, organization and role.
  actor: OrgActor & { role: OrgAccess["role"] },
  cohortId: string,
  input: unknown,
): Promise<ReviewQueuePage> {
  if (!hasPermission(actor.role, "hours:approve")) {
    throw new ForbiddenError("You do not have permission to review hours.");
  }
  const q = reviewQueueQuerySchema.parse(input);
  if (!idParam.safeParse(cohortId).success) throw new NotFoundError("Cohort not found.");
  return withDbContext(dbContext(actor), async (tx) => {
    const [cohort] = await tx
      .select({ id: cohorts.id })
      .from(cohorts)
      .where(and(eq(cohorts.id, cohortId), eq(cohorts.organizationId, actor.org.id)))
      .limit(1);
    if (!cohort) throw new NotFoundError("Cohort not found.");
    const dir = q.dir === "asc" ? asc : desc;
    const primary = {
      submitted: [],
      activity: [dir(hourEntries.activityDate)],
      status: [dir(hourEntries.status)],
      category: [dir(hourEntries.category)],
      // Unassigned (no effective reviewer) always last.
      reviewer: [sql`${reviewerUser.name} ${sql.raw(q.dir === "asc" ? "ASC" : "DESC")} NULLS LAST`],
    }[q.sort];
    const rows = await selectStaff(tx)
      .where(
        and(
          eq(hourEntries.organizationId, actor.org.id),
          eq(enrollments.cohortId, cohortId),
          q.status === "all" ? undefined : eq(hourEntries.status, q.status),
          q.category ? eq(hourEntries.category, q.category) : undefined,
          q.assigned === "me" ? eq(cohortTrainers.userId, actor.user.id) : undefined,
        ),
      )
      .orderBy(...primary, dir(hourEntries.createdAt), dir(hourEntries.id))
      // One row more than the page tells us whether there is a next page (no count query).
      .limit(q.pageSize + 1)
      .offset((q.page - 1) * q.pageSize);
    return {
      entries: rows.slice(0, q.pageSize).map(toStaff),
      query: q,
      page: q.page,
      pageSize: q.pageSize,
      hasNext: rows.length > q.pageSize,
      hasPrevious: q.page > 1,
    };
  });
}

/**
 * Approved and pending minutes per enrollment of a cohort, summed IN THE DATABASE (the same
 * rule as totalsOf and the progress loaders: only approved counts; pending = submitted).
 */
export async function cohortHourTotals(
  actor: OrgActor,
  cohortId: string,
): Promise<Map<string, HourTotals>> {
  return withDbContext(dbContext(actor), async (tx) => {
    const rows = await tx
      .select({
        enrollmentId: hourEntries.enrollmentId,
        approvedMinutes: sql<number>`coalesce(sum(${hourEntries.minutes}) FILTER (WHERE ${hourEntries.status} = 'approved'), 0)::int`,
        pendingMinutes: sql<number>`coalesce(sum(${hourEntries.minutes}) FILTER (WHERE ${hourEntries.status} = 'submitted'), 0)::int`,
      })
      .from(hourEntries)
      .innerJoin(
        enrollments,
        and(
          eq(enrollments.organizationId, hourEntries.organizationId),
          eq(enrollments.id, hourEntries.enrollmentId),
        ),
      )
      .where(and(eq(hourEntries.organizationId, actor.org.id), eq(enrollments.cohortId, cohortId)))
      .groupBy(hourEntries.enrollmentId);
    return new Map(
      rows.map((r) => [
        r.enrollmentId,
        { approvedMinutes: Number(r.approvedMinutes), pendingMinutes: Number(r.pendingMinutes) },
      ]),
    );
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
      .select({ learnerUserId: hourEntries.learnerUserId, enrollmentId: hourEntries.enrollmentId })
      .from(hourEntries)
      .where(and(eq(hourEntries.id, entryId), eq(hourEntries.organizationId, actor.org.id)))
      .limit(1);
    if (!entry) throw entryNotFound();
    // Clear message; the database refuses self-review again (function, guard and CHECK).
    if (entry.learnerUserId === actor.user.id) {
      throw new ForbiddenError("You cannot review your own hours.");
    }
    // Stage 10.3: assessors only for cohorts where they are an active trainer. Clear message
    // here; app.hours_review and the guard enforce it again under the entry lock.
    const allowed = await tx.execute<{ ok: boolean }>(
      sql`SELECT app.can_review_hours(${actor.org.id}::uuid, ${entry.enrollmentId}::uuid) AS ok`,
    );
    if (!allowed.rows[0]?.ok) throw new ForbiddenError(NOT_TRAINER);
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

// ------------------------------------------------------------------ reviewers (Stage 10.4)

export interface ReviewerOption {
  userId: string;
  name: string;
}

/**
 * The reviewers that may be chosen for an enrollment: the ACTIVE trainers of its cohort. For the
 * calling learner's own loggable enrollment, or for staff (app.hours_reviewer_options - learners
 * cannot read trainer assignments directly). Empty when there are none or the caller may not ask.
 */
export async function listReviewerOptions(
  actor: OrgActor,
  enrollmentId: string,
): Promise<ReviewerOption[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const result = await tx.execute<{ user_id: string; name: string }>(
      sql`SELECT user_id, name FROM app.hours_reviewer_options(${actor.org.id}::uuid, ${enrollmentId}::uuid)`,
    );
    return result.rows.map((r) => ({ userId: r.user_id, name: r.name }));
  });
}

/**
 * Owner/admin/coordinator (re)assign the reviewer of a SUBMITTED entry, or clear it (null). The
 * reviewer must be an active trainer of the entry's cohort (app.hours_assign_reviewer + guard).
 * Assigning does not limit who may review. Audit: hours.reviewer_assigned.
 */
export async function assignReviewer(
  actor: OrgActor,
  entryId: string,
  reviewerUserId: string | null,
): Promise<StaffHourEntry> {
  return withDbContext(dbContext(actor), async (tx) => {
    const id = await callFunction(
      tx,
      sql`SELECT app.hours_assign_reviewer(${actor.org.id}::uuid, ${entryId}::uuid,
            ${reviewerUserId}::uuid) AS id`,
    );
    if (!id) throw entryNotFound();
    const [row] = await selectStaff(tx)
      .where(and(eq(hourEntries.id, id), eq(hourEntries.organizationId, actor.org.id)))
      .limit(1);
    if (!row) throw entryNotFound();
    return toStaff(row);
  });
}

// --------------------------------------------------------- revoking approvals (Stage 10.5)

const NOT_MANAGER = "Only coordinators, admins and owners can revoke approvals.";

/**
 * Owner/admin/coordinator take back an APPROVED entry, with a reason (app.hours_revoke_approval +
 * guard). The entry and its approval stay as history; it no longer counts toward approved hours
 * or progress (live progress follows through the existing revision trigger). Audit:
 * hours.approval_revoked - without the reason.
 */
export async function revokeApproval(
  actor: OrgActor,
  entryId: string,
  reason: string,
): Promise<StaffHourEntry> {
  return withDbContext(dbContext(actor), async (tx) => {
    // Clear 403 for staff who may see the entry but not revoke (the function returns NULL then).
    const role = await tx.execute<{ ok: boolean }>(
      sql`SELECT app.has_org_role(${actor.org.id}::uuid,
            ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) AS ok`,
    );
    if (!role.rows[0]?.ok) throw new ForbiddenError(NOT_MANAGER);
    const id = await callFunction(
      tx,
      sql`SELECT app.hours_revoke_approval(${actor.org.id}::uuid, ${entryId}::uuid,
            ${reason}::text) AS id`,
    );
    if (!id) throw entryNotFound();
    const [row] = await selectStaff(tx)
      .where(and(eq(hourEntries.id, id), eq(hourEntries.organizationId, actor.org.id)))
      .limit(1);
    if (!row) throw entryNotFound();
    return toStaff(row);
  });
}
