import "server-only";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext, type TransactionOptions } from "@/server/db/context";
import {
  HOUR_CATEGORIES,
  cohorts,
  enrollments,
  hourEntries,
  programs,
  users,
  type CohortStatus,
  type EnrollmentStatus,
  type HourCategory,
} from "@/server/db/schema";
import { ForbiddenError, NotFoundError } from "@/server/errors";
import { dbContext, idParam } from "./common";

/**
 * Approved-hours ledger (Stage 10.6). READ ONLY: every approved entry of an enrollment in date
 * order with a running total, plus revoked entries kept as clearly marked history that never
 * count. Totals use exactly the progress calculator's rule (only status = 'approved' counts -
 * see loadHours in progress.ts), and everything comes from ONE snapshot like the progress
 * loaders. Restricted app role + RLS context; every query also filters by the verified
 * organization.
 *
 * - Staff (enrollments:view - same as the learner progress page): any enrollment of the org.
 * - Learners (records:view-own): their OWN enrollments, while app.learner_can_view_hours allows
 *   (the same rule as their hours and My progress).
 */

const SNAPSHOT: TransactionOptions = { isolationLevel: "repeatable read", accessMode: "read only" };
const LEDGER_STATUSES = ["approved", "revoked"] as const;
type LedgerStatus = (typeof LEDGER_STATUSES)[number];

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

/**
 * A person shown on the ledger. null when the name is not visible (no longer a member). On the
 * learner ledger only the name is given (id null) - from app.my_hour_reviewer_names (0023/0025).
 */
export type LedgerPerson = { id: string | null; name: string } | null;

/** An APPROVED entry: counted, with the running total. */
export interface LedgerEntry {
  id: string;
  activityDate: string;
  minutes: number;
  category: HourCategory;
  description: string;
  /** When it was approved, and by whom. */
  reviewedAt: Date | null;
  reviewer: LedgerPerson;
  /** Approved minutes up to and including this entry. */
  runningApprovedMinutes: number;
}

/** A REVOKED approval (Stage 10.5): shown separately, never counted. */
export interface RevokedLedgerEntry {
  id: string;
  activityDate: string;
  minutes: number;
  category: HourCategory;
  description: string;
  /** The original approval, kept as history. */
  reviewedAt: Date | null;
  reviewer: LedgerPerson;
  revokedAt: Date | null;
  revocationReason: string | null;
  /** Who revoked it. */
  revoker: LedgerPerson;
}

export interface LedgerTotals {
  /** Same number the progress calculator uses. */
  approvedMinutes: number;
  /** Display only: minutes taken back (never counted). */
  revokedMinutes: number;
  /** Approved minutes per category: always all five, in display order (0 when none). */
  byCategory: { category: HourCategory; approvedMinutes: number }[];
}

export interface HourLedger {
  /** Approved entries only, in ledger order, each with the running approved total. */
  entries: LedgerEntry[];
  /** Revoked approvals, in the same order - separate, never counted. */
  revoked: RevokedLedgerEntry[];
  totals: LedgerTotals;
}

export interface LedgerRow {
  id: string;
  activityDate: string;
  minutes: number;
  category: HourCategory;
  description: string;
  status: LedgerStatus;
  reviewedAt: Date | null;
  reviewerId: string | null;
  reviewerName: string | null;
  revokedAt: Date | null;
  revocationReason: string | null;
  revokerId: string | null;
  revokerName: string | null;
}

const time = (d: Date | null) => d?.getTime() ?? 0;
const person = (id: string | null, name: string | null): LedgerPerson =>
  name !== null ? { id, name } : null;

/**
 * Pure: order (activity date, then approval time, then id - stable), running total and category
 * totals, in integer minutes. Only APPROVED entries count; revoked ones go to their own list.
 * One calculation for the staff and the learner ledger. Exported for unit tests.
 */
export function buildLedger(rows: readonly LedgerRow[]): HourLedger {
  const sorted = [...rows].sort(
    (a, b) =>
      a.activityDate.localeCompare(b.activityDate) ||
      time(a.reviewedAt) - time(b.reviewedAt) ||
      a.id.localeCompare(b.id),
  );
  const byCategory = new Map<HourCategory, number>(HOUR_CATEGORIES.map((c) => [c, 0]));
  let running = 0;
  let revokedMinutes = 0;
  const entries: LedgerEntry[] = [];
  const revoked: RevokedLedgerEntry[] = [];
  for (const r of sorted) {
    const base = {
      id: r.id,
      activityDate: r.activityDate,
      minutes: r.minutes,
      category: r.category,
      description: r.description,
      reviewedAt: r.reviewedAt,
      reviewer: person(r.reviewerId, r.reviewerName),
    };
    if (r.status === "approved") {
      running += r.minutes;
      byCategory.set(r.category, (byCategory.get(r.category) ?? 0) + r.minutes);
      entries.push({ ...base, runningApprovedMinutes: running });
    } else {
      revokedMinutes += r.minutes;
      revoked.push({
        ...base,
        revokedAt: r.revokedAt,
        revocationReason: r.revocationReason,
        revoker: person(r.revokerId, r.revokerName),
      });
    }
  }
  return {
    entries,
    revoked,
    totals: {
      approvedMinutes: running,
      revokedMinutes,
      byCategory: HOUR_CATEGORIES.map((category) => ({
        category,
        approvedMinutes: byCategory.get(category) ?? 0,
      })),
    },
  };
}

const reviewerUser = alias(users, "ledger_reviewer");
const revokerUser = alias(users, "ledger_revoker");

/**
 * Approved and revoked entries of the given enrollments. With learnerUserId: only that
 * learner's entries, and approver / revoker NAMES only through app.my_hour_reviewer_names
 * (0023, extended in 0025) - learners may not read other members (users RLS:
 * app.shares_current_org is staff only).
 */
async function loadLedgerRows(
  tx: Tx,
  actor: OrgAccess,
  enrollmentIds: string[],
  learnerUserId?: string,
): Promise<Map<string, LedgerRow[]>> {
  const byEnrollment = new Map<string, LedgerRow[]>(enrollmentIds.map((id) => [id, []]));
  if (enrollmentIds.length === 0) return byEnrollment;
  const rows = await tx
    .select({
      enrollmentId: hourEntries.enrollmentId,
      id: hourEntries.id,
      activityDate: hourEntries.activityDate,
      minutes: hourEntries.minutes,
      category: hourEntries.category,
      description: hourEntries.description,
      status: hourEntries.status,
      reviewedAt: hourEntries.reviewedAt,
      // Staff (subject to RLS on users). Ignored for learners (see below).
      reviewerId: reviewerUser.id,
      reviewerName: reviewerUser.name,
      revokedAt: hourEntries.revokedAt,
      revocationReason: hourEntries.revocationReason,
      // Who revoked it - same rule as the approver (staff, members only; learners: below).
      revokerId: revokerUser.id,
      revokerName: revokerUser.name,
    })
    .from(hourEntries)
    .leftJoin(reviewerUser, eq(reviewerUser.id, hourEntries.reviewedByUserId))
    .leftJoin(revokerUser, eq(revokerUser.id, hourEntries.revokedByUserId))
    .where(
      and(
        eq(hourEntries.organizationId, actor.org.id),
        inArray(hourEntries.enrollmentId, enrollmentIds),
        inArray(hourEntries.status, [...LEDGER_STATUSES]),
        learnerUserId ? eq(hourEntries.learnerUserId, learnerUserId) : undefined,
      ),
    )
    .orderBy(asc(hourEntries.activityDate), asc(hourEntries.reviewedAt), asc(hourEntries.id));
  for (const { enrollmentId, status, ...r } of rows) {
    // Learners: never ids, and names only from the trusted function below.
    const people = learnerUserId
      ? { reviewerId: null, reviewerName: null, revokerId: null, revokerName: null }
      : {};
    byEnrollment.get(enrollmentId)?.push({ ...r, ...people, status: status as LedgerStatus });
  }
  if (learnerUserId) {
    const own = [...byEnrollment.values()].flat();
    if (own.length > 0) {
      // The database decides: only the caller's own visible ledger entries, names only.
      const names = await tx.execute<{
        entry_id: string;
        reviewer_name: string | null;
        revoker_name: string | null;
      }>(
        sql`SELECT entry_id, reviewer_name, revoker_name FROM app.my_hour_reviewer_names(
              ${actor.org.id}::uuid,
              ARRAY[${sql.join(
                own.map((r) => sql`${r.id}`),
                sql`, `,
              )}]::uuid[])`,
      );
      const byEntry = new Map(names.rows.map((n) => [n.entry_id, n]));
      for (const r of own) {
        r.reviewerName = byEntry.get(r.id)?.reviewer_name ?? null;
        r.revokerName = byEntry.get(r.id)?.revoker_name ?? null;
      }
    }
  }
  return byEnrollment;
}

function validId(id: string, what: string): string {
  if (!idParam.safeParse(id).success) throw new NotFoundError(`${what} not found.`);
  return id;
}

// ------------------------------------------------------------------------------ staff

export interface EnrollmentHourLedger extends HourLedger {
  enrollment: {
    id: string;
    status: EnrollmentStatus;
    /** null when the learner is no longer a member (details not visible). */
    learner: { id: string; name: string; email: string | null } | null;
  };
  cohort: { id: string; name: string; status: CohortStatus };
  program: { id: string; name: string };
}

/** One enrollment's ledger. Staff only (enrollments:view). */
export async function getEnrollmentHourLedger(
  actor: OrgAccess,
  enrollmentId: string,
): Promise<EnrollmentHourLedger> {
  if (!hasPermission(actor.role, "enrollments:view")) {
    throw new ForbiddenError("You do not have permission to view this hours ledger.");
  }
  validId(enrollmentId, "Enrollment");
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      const [e] = await tx
        .select({
          id: enrollments.id,
          status: enrollments.status,
          learnerId: users.id,
          learnerName: users.name,
          learnerEmail: users.email,
          cohortId: cohorts.id,
          cohortName: cohorts.name,
          cohortStatus: cohorts.status,
          programId: programs.id,
          programName: programs.name,
        })
        .from(enrollments)
        .innerJoin(
          cohorts,
          and(
            eq(cohorts.organizationId, enrollments.organizationId),
            eq(cohorts.id, enrollments.cohortId),
          ),
        )
        .innerJoin(
          programs,
          and(
            eq(programs.organizationId, cohorts.organizationId),
            eq(programs.id, cohorts.programId),
          ),
        )
        .leftJoin(users, eq(users.id, enrollments.userId))
        .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.organizationId, actor.org.id)))
        .limit(1);
      if (!e) throw new NotFoundError("Enrollment not found.");
      const rows = await loadLedgerRows(tx, actor, [e.id]);
      return {
        enrollment: {
          id: e.id,
          status: e.status,
          learner: e.learnerId
            ? { id: e.learnerId, name: e.learnerName ?? "", email: e.learnerEmail }
            : null,
        },
        cohort: { id: e.cohortId, name: e.cohortName, status: e.cohortStatus },
        program: { id: e.programId, name: e.programName },
        ...buildLedger(rows.get(e.id) ?? []),
      };
    },
    SNAPSHOT,
  );
}

// ------------------------------------------------------------------------------ learner

export interface MyHourLedger extends HourLedger {
  enrollmentId: string;
  status: EnrollmentStatus;
  /** null when the learner may not see them any more. */
  cohort: { id: string; name: string } | null;
  program: { id: string; name: string } | null;
  /** false for an enrollment of an EARLIER membership: hours not visible (no entries). */
  available: boolean;
}

/** The CALLING learner's ledgers, one per enrollment in this organization, newest first. */
export async function getMyHourLedgers(actor: OrgAccess): Promise<MyHourLedger[]> {
  if (!hasPermission(actor.role, "records:view-own")) {
    throw new ForbiddenError("Only learners can view their own approved hours.");
  }
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      const rows = await tx
        .select({
          id: enrollments.id,
          status: enrollments.status,
          cId: cohorts.id,
          cName: cohorts.name,
          pId: programs.id,
          pName: programs.name,
        })
        .from(enrollments)
        .leftJoin(
          cohorts,
          and(
            eq(cohorts.organizationId, enrollments.organizationId),
            eq(cohorts.id, enrollments.cohortId),
          ),
        )
        .leftJoin(
          programs,
          and(
            eq(programs.organizationId, cohorts.organizationId),
            eq(programs.id, cohorts.programId),
          ),
        )
        .where(
          and(eq(enrollments.organizationId, actor.org.id), eq(enrollments.userId, actor.user.id)),
        )
        .orderBy(desc(enrollments.createdAt), asc(enrollments.id));

      const visible: string[] = [];
      for (const r of rows) {
        const ok = await tx.execute<{ ok: boolean }>(
          sql`SELECT app.learner_can_view_hours(${actor.org.id}::uuid, ${r.id}::uuid) AS ok`,
        );
        if (ok.rows[0]?.ok === true) visible.push(r.id);
      }
      const ledgerRows = await loadLedgerRows(tx, actor, visible, actor.user.id);
      return rows.map((r) => {
        const available = visible.includes(r.id);
        return {
          enrollmentId: r.id,
          status: r.status,
          cohort: r.cId && r.cName ? { id: r.cId, name: r.cName } : null,
          program: r.pId && r.pName ? { id: r.pId, name: r.pName } : null,
          available,
          ...buildLedger(available ? (ledgerRows.get(r.id) ?? []) : []),
        };
      });
    },
    SNAPSHOT,
  );
}
