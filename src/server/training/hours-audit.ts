import "server-only";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext, type TransactionOptions } from "@/server/db/context";
import {
  HOUR_CATEGORIES,
  HOUR_ENTRY_STATUSES,
  auditEvents,
  cohorts,
  enrollments,
  hourEntries,
  users,
  type HourCategory,
  type HourEntryStatus,
} from "@/server/db/schema";
import { ForbiddenError, NotFoundError } from "@/server/errors";
import { dbContext, idParam } from "./common";

/**
 * Hours audit history (Stage 10.7). READ ONLY.
 *
 * - Per-entry history for staff (enrollments:view): app.hours_entry_history (drizzle/0024) -
 *   coordinators and assessors cannot read audit_events directly, so the database decides.
 * - Per-entry history for the entry's own learner (records:view-own):
 *   app.my_hours_entry_history - status events only; no actor, no details, no reviewer events.
 * - Organization-wide hours audit for owners/admins (audit:view): read under RLS on
 *   audit_events (owners/admins of the CURRENT organization only, drizzle/0006), always also
 *   filtered by the verified organization.
 *
 * Audit details never contain free text (descriptions, notes, rejection or revocation reasons):
 * every hours writer stores ids, minutes, category, changed field NAMES and status changes only.
 * Whatever a row holds, only the allowlisted keys below are ever returned.
 */

const SNAPSHOT: TransactionOptions = { isolationLevel: "repeatable read", accessMode: "read only" };

/** Every hours action the application writes (hours.ts and drizzle/0009-0022). */
export const HOURS_AUDIT_ACTIONS = [
  "hours.submitted",
  "hours.updated",
  "hours.withdrawn",
  "hours.approved",
  "hours.rejected",
  "hours.reviewer_assigned",
  "hours.approval_revoked",
] as const;
export type HoursAuditAction = (typeof HOURS_AUDIT_ACTIONS)[number];

/** What a learner sees about their own entry: its status history, nothing internal. */
export const LEARNER_HISTORY_ACTIONS = HOURS_AUDIT_ACTIONS.filter(
  (a) => a !== "hours.reviewer_assigned",
);

/** The only detail fields that ever leave this module (same allowlist as the database). */
export interface SafeHoursDetails {
  minutes?: number;
  category?: HourCategory;
  /** Names of the changed fields (never their values). */
  fields?: string[];
  from?: HourEntryStatus;
  to?: HourEntryStatus;
  reviewerUserId?: string | null;
  previousReviewerUserId?: string | null;
}

const isUuid = (v: unknown): v is string => typeof v === "string" && idParam.safeParse(v).success;

/** Picks the allowlisted, well-typed detail fields; anything else is dropped. */
export function safeHoursDetails(raw: unknown): SafeHoursDetails {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const d = raw as Record<string, unknown>;
  const out: SafeHoursDetails = {};
  if (typeof d.minutes === "number" && Number.isInteger(d.minutes)) out.minutes = d.minutes;
  if (
    typeof d.category === "string" &&
    (HOUR_CATEGORIES as readonly string[]).includes(d.category)
  ) {
    out.category = d.category as HourCategory;
  }
  if (Array.isArray(d.fields)) {
    const known = ["activityDate", "minutes", "description", "category"];
    out.fields = d.fields.filter((f): f is string => typeof f === "string" && known.includes(f));
  }
  const status = (v: unknown) =>
    typeof v === "string" && (HOUR_ENTRY_STATUSES as readonly string[]).includes(v)
      ? (v as HourEntryStatus)
      : undefined;
  if (status(d.from)) out.from = status(d.from);
  if (status(d.to)) out.to = status(d.to);
  if ("reviewerUserId" in d)
    out.reviewerUserId = isUuid(d.reviewerUserId) ? d.reviewerUserId : null;
  if ("previousReviewerUserId" in d) {
    out.previousReviewerUserId = isUuid(d.previousReviewerUserId) ? d.previousReviewerUserId : null;
  }
  return out;
}

function validId(id: string, what: string): string {
  if (!idParam.safeParse(id).success) throw new NotFoundError(`${what} not found.`);
  return id;
}

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

/** Names of the given users - only those RLS lets the caller see (members of the org). */
async function userNames(tx: Tx, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter(isUuid))];
  if (wanted.length === 0) return new Map();
  const rows = await tx
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name]));
}

// --------------------------------------------------------------------- staff: one entry

export interface StaffHistoryEvent {
  id: string;
  action: HoursAuditAction;
  at: Date;
  /** null when the actor's account is gone; name null when no longer a member. */
  actor: { id: string; name: string | null } | null;
  details: SafeHoursDetails;
}

export interface StaffEntryHistory {
  entry: {
    id: string;
    enrollmentId: string;
    activityDate: string;
    minutes: number;
    category: HourCategory;
    status: HourEntryStatus;
    learner: { id: string; name: string } | null;
  };
  events: StaffHistoryEvent[];
  /** Names for reviewerUserId / previousReviewerUserId (members only). */
  reviewerNames: Record<string, string>;
}

/** One entry's full hours history. Staff only (enrollments:view). */
export async function getEntryHistory(
  actor: OrgAccess,
  entryId: string,
): Promise<StaffEntryHistory> {
  if (!hasPermission(actor.role, "enrollments:view")) {
    throw new ForbiddenError("You do not have permission to view hours history.");
  }
  validId(entryId, "Hour entry");
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      const [e] = await tx
        .select({
          id: hourEntries.id,
          enrollmentId: hourEntries.enrollmentId,
          activityDate: hourEntries.activityDate,
          minutes: hourEntries.minutes,
          category: hourEntries.category,
          status: hourEntries.status,
          learnerId: users.id,
          learnerName: users.name,
        })
        .from(hourEntries)
        .leftJoin(users, eq(users.id, hourEntries.learnerUserId))
        .where(and(eq(hourEntries.id, entryId), eq(hourEntries.organizationId, actor.org.id)))
        .limit(1);
      if (!e) throw new NotFoundError("Hour entry not found.");
      const result = await tx.execute<{
        event_id: string;
        action: string;
        created_at: Date | string;
        actor_user_id: string | null;
        actor_name: string | null;
        details: unknown;
      }>(sql`SELECT * FROM app.hours_entry_history(${actor.org.id}::uuid, ${entryId}::uuid)`);
      const events: StaffHistoryEvent[] = result.rows
        .filter((r) => (HOURS_AUDIT_ACTIONS as readonly string[]).includes(r.action))
        .map((r) => ({
          id: r.event_id,
          action: r.action as HoursAuditAction,
          at: new Date(r.created_at),
          actor: r.actor_user_id ? { id: r.actor_user_id, name: r.actor_name } : null,
          details: safeHoursDetails(r.details),
        }));
      const names = await userNames(
        tx,
        events.flatMap((ev) => [ev.details.reviewerUserId, ev.details.previousReviewerUserId]),
      );
      return {
        entry: {
          id: e.id,
          enrollmentId: e.enrollmentId,
          activityDate: e.activityDate,
          minutes: e.minutes,
          category: e.category,
          status: e.status,
          learner: e.learnerId ? { id: e.learnerId, name: e.learnerName ?? "" } : null,
        },
        events,
        reviewerNames: Object.fromEntries(names),
      };
    },
    SNAPSHOT,
  );
}

// ------------------------------------------------------------------ learner: own entry

export interface LearnerHistoryEvent {
  id: string;
  action: Exclude<HoursAuditAction, "hours.reviewer_assigned">;
  at: Date;
}

export interface MyEntryHistory {
  entry: {
    id: string;
    activityDate: string;
    minutes: number;
    category: HourCategory;
    description: string;
    status: HourEntryStatus;
  };
  events: LearnerHistoryEvent[];
}

/** The status history of the CALLING learner's own entry. Learners only (records:view-own). */
export async function getMyEntryHistory(
  actor: OrgAccess,
  entryId: string,
): Promise<MyEntryHistory> {
  if (!hasPermission(actor.role, "records:view-own")) {
    throw new ForbiddenError("Only learners can view the history of their own hours.");
  }
  validId(entryId, "Hour entry");
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      // RLS: a learner reads only their own entries, while app.learner_can_view_hours allows.
      const [e] = await tx
        .select({
          id: hourEntries.id,
          activityDate: hourEntries.activityDate,
          minutes: hourEntries.minutes,
          category: hourEntries.category,
          description: hourEntries.description,
          status: hourEntries.status,
        })
        .from(hourEntries)
        .where(
          and(
            eq(hourEntries.id, entryId),
            eq(hourEntries.organizationId, actor.org.id),
            eq(hourEntries.learnerUserId, actor.user.id),
          ),
        )
        .limit(1);
      if (!e) throw new NotFoundError("Hour entry not found.");
      const result = await tx.execute<{
        event_id: string;
        action: string;
        created_at: Date | string;
      }>(sql`SELECT * FROM app.my_hours_entry_history(${actor.org.id}::uuid, ${entryId}::uuid)`);
      const events = result.rows
        .filter((r) => (LEARNER_HISTORY_ACTIONS as readonly string[]).includes(r.action))
        .map((r) => ({
          id: r.event_id,
          action: r.action as LearnerHistoryEvent["action"],
          at: new Date(r.created_at),
        }));
      return { entry: e, events };
    },
    SNAPSHOT,
  );
}

// --------------------------------------------------------- organization-wide (owner/admin)

export const HOURS_AUDIT_PAGE_SIZE = 25;
const MAX_PAGE = 1000;

const blankToUndefined = (v: unknown) => (v === "" ? undefined : v);

/** Query-string filters for the organization hours audit page. Unknown keys are ignored. */
export const hoursAuditFilterSchema = z
  .object({
    action: z.preprocess(
      blankToUndefined,
      z.enum(HOURS_AUDIT_ACTIONS, { message: "Choose a valid action." }).optional(),
    ),
    cohortId: z.preprocess(blankToUndefined, idParam.optional()),
    from: z.preprocess(
      blankToUndefined,
      z.iso.date({ message: "From must be a date (YYYY-MM-DD)." }).optional(),
    ),
    to: z.preprocess(
      blankToUndefined,
      z.iso.date({ message: "To must be a date (YYYY-MM-DD)." }).optional(),
    ),
    page: z.preprocess(
      blankToUndefined,
      z.coerce
        .number({ message: "Page must be a number." })
        .int({ message: "Page must be a whole number." })
        .min(1, { message: "Page must be 1 or more." })
        .max(MAX_PAGE, { message: `Page must be ${MAX_PAGE} or less.` })
        .default(1),
    ),
  })
  .strict()
  .refine((f) => !f.from || !f.to || f.from <= f.to, {
    message: "From must be on or before To.",
    path: ["to"],
  });
export type HoursAuditFilters = z.infer<typeof hoursAuditFilterSchema>;

export interface OrgHoursAuditEvent {
  id: string;
  action: HoursAuditAction;
  at: Date;
  actor: { id: string; name: string | null } | null;
  entryId: string | null;
  learner: { id: string; name: string | null } | null;
  cohort: { id: string; name: string } | null;
  details: SafeHoursDetails;
}

export interface OrgHoursAuditPage {
  events: OrgHoursAuditEvent[];
  page: number;
  hasNext: boolean;
  reviewerNames: Record<string, string>;
}

/**
 * Hours audit events of the CURRENT organization, newest first (created_at, then id - a stable,
 * deterministic order), 25 per page. Owners and admins only (audit:view; RLS says the same).
 */
export async function listOrgHoursAudit(
  actor: OrgAccess,
  input: unknown,
): Promise<OrgHoursAuditPage> {
  if (!hasPermission(actor.role, "audit:view")) {
    throw new ForbiddenError("Only owners and admins can view the audit log.");
  }
  const f = hoursAuditFilterSchema.parse(input);
  const actorUser = alias(users, "audit_actor");
  const learnerUser = alias(users, "audit_learner");
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      const rows = await tx
        .select({
          id: auditEvents.id,
          action: auditEvents.action,
          at: auditEvents.createdAt,
          actorId: auditEvents.actorUserId,
          actorName: actorUser.name,
          details: auditEvents.details,
          entryId: hourEntries.id,
          learnerId: hourEntries.learnerUserId,
          learnerName: learnerUser.name,
          cohortId: cohorts.id,
          cohortName: cohorts.name,
        })
        .from(auditEvents)
        // The entry, its enrollment and cohort come from the authoritative tables (not details).
        .leftJoin(
          hourEntries,
          and(
            eq(hourEntries.organizationId, auditEvents.organizationId),
            sql`${hourEntries.id}::text = ${auditEvents.targetId}`,
          ),
        )
        .leftJoin(
          enrollments,
          and(
            eq(enrollments.organizationId, hourEntries.organizationId),
            eq(enrollments.id, hourEntries.enrollmentId),
          ),
        )
        .leftJoin(
          cohorts,
          and(
            eq(cohorts.organizationId, enrollments.organizationId),
            eq(cohorts.id, enrollments.cohortId),
          ),
        )
        .leftJoin(actorUser, eq(actorUser.id, auditEvents.actorUserId))
        .leftJoin(learnerUser, eq(learnerUser.id, hourEntries.learnerUserId))
        .where(
          and(
            eq(auditEvents.organizationId, actor.org.id),
            eq(auditEvents.targetType, "hour_entry"),
            inArray(auditEvents.action, f.action ? [f.action] : [...HOURS_AUDIT_ACTIONS]),
            f.cohortId ? eq(cohorts.id, f.cohortId) : undefined,
            // Whole UTC days, both ends inclusive.
            f.from
              ? gte(auditEvents.createdAt, sql`(${f.from}::date)::timestamp AT TIME ZONE 'UTC'`)
              : undefined,
            f.to
              ? lt(auditEvents.createdAt, sql`(${f.to}::date + 1)::timestamp AT TIME ZONE 'UTC'`)
              : undefined,
          ),
        )
        .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
        .limit(HOURS_AUDIT_PAGE_SIZE + 1)
        .offset((f.page - 1) * HOURS_AUDIT_PAGE_SIZE);
      const pageRows = rows.slice(0, HOURS_AUDIT_PAGE_SIZE);
      const events: OrgHoursAuditEvent[] = pageRows.map((r) => ({
        id: r.id,
        action: r.action as HoursAuditAction,
        at: r.at,
        actor: r.actorId ? { id: r.actorId, name: r.actorName } : null,
        entryId: r.entryId,
        learner: r.learnerId ? { id: r.learnerId, name: r.learnerName } : null,
        cohort: r.cohortId && r.cohortName ? { id: r.cohortId, name: r.cohortName } : null,
        details: safeHoursDetails(r.details),
      }));
      const names = await userNames(
        tx,
        events.flatMap((ev) => [ev.details.reviewerUserId, ev.details.previousReviewerUserId]),
      );
      return {
        events,
        page: f.page,
        hasNext: rows.length > HOURS_AUDIT_PAGE_SIZE,
        reviewerNames: Object.fromEntries(names),
      };
    },
    SNAPSHOT,
  );
}
