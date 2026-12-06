import "server-only";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext, type TransactionOptions } from "@/server/db/context";
import {
  assessmentAttempts,
  assessments,
  cohorts,
  completions,
  courses,
  credentialRequirements,
  enrollments,
  hourEntries,
  modules,
  programs,
  users,
  type CohortStatus,
  type CompletionKind,
  type CompletionStatus,
  type EnrollmentStatus,
  type HourCategory,
  type RequirementKind,
} from "@/server/db/schema";
import { ForbiddenError, NotFoundError } from "@/server/errors";
import { dbContext, idParam } from "./common";
import type { HourTotals } from "./hours";
import { eligibilityFor, type Eligibility } from "./eligibility";
import { kindOrder } from "./requirements";
import {
  calculateProgress,
  summarizeCohort,
  type CohortSummary,
  type ProgressCompletion,
  type ProgressRequirement,
  type ProgressResult,
} from "./progress-calc";

/**
 * Progress loaders (Stage 8.4): read PostgreSQL (the only source of truth) and hand the data to
 * the pure calculator in progress-calc.ts - the formula lives ONLY there.
 *
 * - One REPEATABLE READ, READ ONLY transaction per call: requirements, approved hours,
 *   completions and enrollment statuses all come from the same database snapshot.
 * - Runs as the restricted app role with the RLS context; every query also filters by the
 *   verified organization. IDs from the request are only used to look rows up.
 * - Staff only (enrollments:view: owner, admin, coordinator, assessor - assessors see every
 *   cohort of the organization, decision D). Learners use getMyProgress.
 * - This is PROGRESS, not an eligibility or certification decision.
 * - Stage 11.4: "pass assessment" uses PostgreSQL's pass/fail of NON-VOIDED attempts of THIS
 *   enrollment; "minimum programme duration" uses the enrollment date and the database time of
 *   the snapshot (never the browser's or the app server's clock).
 */

const SNAPSHOT: TransactionOptions = { isolationLevel: "repeatable read", accessMode: "read only" };

export interface RequirementInfo {
  id: string;
  kind: RequirementKind;
  minMinutes: number | null;
  course: { id: string; name: string } | null;
  module: { id: string; name: string } | null;
  /** pass_assessment only (Stage 11.4). */
  assessment?: { id: string; title: string } | null;
  /** minimum_programme_duration only (Stage 11.4): whole days. */
  minDays?: number | null;
  /** category_hours only (Stage 11.4): the hour category (minMinutes is the minimum). */
  hourCategory?: HourCategory | null;
}

export interface LearnerProgress {
  enrollmentId: string;
  /** null when the learner is no longer a member (details not visible). */
  learner: { id: string; name: string; email: string | null } | null;
  status: EnrollmentStatus;
  /** The enrollment date: minimum programme duration counts from here (Stage 11.4). */
  enrolledAt: Date;
  /** approvedMinutes counts toward progress; pendingMinutes is display only. */
  hours: HourTotals;
  progress: ProgressResult;
}

export interface CohortInfo {
  id: string;
  programId: string;
  name: string;
  status: CohortStatus;
  startDate: string;
  endDate: string;
}

export interface CohortProgress {
  cohort: CohortInfo;
  /**
   * Database time of the snapshot (transaction start) - for "updated ... ago" displays.
   * NOT a version: the live-update revision counter comes with the publisher (approved design).
   */
  asOf: Date;
  requirements: RequirementInfo[];
  summary: CohortSummary;
  /** All enrollments (active, completed, withdrawn), by learner name. */
  learners: LearnerProgress[];
}

export interface CompletionRecord {
  id: string;
  kind: CompletionKind;
  courseId: string;
  moduleId: string | null;
  status: CompletionStatus;
  note: string | null;
  recordedAt: Date;
  recordedByUserId: string | null;
  revokedAt: Date | null;
  revokedByUserId: string | null;
}

export interface EnrollmentProgress {
  cohort: CohortInfo;
  asOf: Date;
  requirements: RequirementInfo[];
  enrollment: LearnerProgress;
  /** Every completion of this enrollment, revoked ones included (history). */
  completions: CompletionRecord[];
  /**
   * Stage 11.5: PostgreSQL's eligibility decision (app.evaluate_eligibility, same snapshot) and
   * whether the explanation above agrees with it.
   */
  eligibility: Eligibility | null;
}

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

function requireStaff(actor: OrgAccess) {
  if (!hasPermission(actor.role, "enrollments:view")) {
    throw new ForbiddenError("You do not have permission to view cohort progress.");
  }
}

/** A malformed id is "not found", like an unknown one (never a database error). */
function validId(id: string, what: string): string {
  if (!idParam.safeParse(id).success) throw new NotFoundError(`${what} not found.`);
  return id;
}

async function snapshotTime(tx: Tx): Promise<Date> {
  const result = await tx.execute<{ as_of: Date | string }>(sql`SELECT now() AS as_of`);
  return new Date(result.rows[0].as_of);
}

async function loadCohort(tx: Tx, actor: OrgAccess, cohortId: string): Promise<CohortInfo> {
  const [cohort] = await tx
    .select({
      id: cohorts.id,
      programId: cohorts.programId,
      name: cohorts.name,
      status: cohorts.status,
      startDate: cohorts.startDate,
      endDate: cohorts.endDate,
    })
    .from(cohorts)
    .where(and(eq(cohorts.id, cohortId), eq(cohorts.organizationId, actor.org.id)))
    .limit(1);
  if (!cohort) throw new NotFoundError("Cohort not found.");
  return cohort;
}

/** The program's ACTIVE requirements (removed ones never count). */
async function loadRequirements(
  tx: Tx,
  actor: OrgAccess,
  programId: string,
): Promise<RequirementInfo[]> {
  const rows = await tx
    .select({
      id: credentialRequirements.id,
      kind: credentialRequirements.kind,
      minMinutes: credentialRequirements.minMinutes,
      // Ids from the requirement itself; names from the joined rows.
      courseId: credentialRequirements.courseId,
      courseName: courses.name,
      moduleId: credentialRequirements.moduleId,
      moduleName: modules.name,
      assessmentId: credentialRequirements.assessmentId,
      assessmentTitle: assessments.title,
      minDays: credentialRequirements.minDays,
      hourCategory: credentialRequirements.hourCategory,
    })
    .from(credentialRequirements)
    .leftJoin(
      courses,
      and(
        eq(courses.organizationId, credentialRequirements.organizationId),
        eq(courses.id, credentialRequirements.courseId),
      ),
    )
    .leftJoin(
      modules,
      and(
        eq(modules.organizationId, credentialRequirements.organizationId),
        eq(modules.id, credentialRequirements.moduleId),
      ),
    )
    .leftJoin(
      assessments,
      and(
        eq(assessments.organizationId, credentialRequirements.organizationId),
        eq(assessments.programId, credentialRequirements.programId),
        eq(assessments.id, credentialRequirements.assessmentId),
      ),
    )
    .where(
      and(
        eq(credentialRequirements.organizationId, actor.org.id),
        eq(credentialRequirements.programId, programId),
        eq(credentialRequirements.status, "active"),
      ),
    )
    .orderBy(
      kindOrder(credentialRequirements.kind),
      asc(credentialRequirements.hourCategory),
      asc(courses.position),
      asc(modules.position),
      asc(assessments.title),
    );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    minMinutes: r.minMinutes,
    course: r.courseId ? { id: r.courseId, name: r.courseName ?? "" } : null,
    module: r.moduleId ? { id: r.moduleId, name: r.moduleName ?? "" } : null,
    assessment: r.assessmentId ? { id: r.assessmentId, title: r.assessmentTitle ?? "" } : null,
    minDays: r.minDays,
    hourCategory: r.hourCategory,
  }));
}

interface EnrollmentRow {
  enrollmentId: string;
  status: EnrollmentStatus;
  enrolledAt: Date;
  learner: LearnerProgress["learner"];
}

async function loadEnrollments(
  tx: Tx,
  actor: OrgAccess,
  cohortId: string,
  enrollmentId?: string,
): Promise<EnrollmentRow[]> {
  const rows = await tx
    .select({
      enrollmentId: enrollments.id,
      status: enrollments.status,
      enrolledAt: enrollments.createdAt,
      learnerId: users.id,
      learnerName: users.name,
      learnerEmail: users.email,
    })
    .from(enrollments)
    .leftJoin(users, eq(users.id, enrollments.userId))
    .where(
      and(
        eq(enrollments.organizationId, actor.org.id),
        eq(enrollments.cohortId, cohortId),
        enrollmentId ? eq(enrollments.id, enrollmentId) : undefined,
      ),
    )
    .orderBy(asc(users.name), asc(enrollments.createdAt), asc(enrollments.id));
  return rows.map((r) => ({
    enrollmentId: r.enrollmentId,
    status: r.status,
    enrolledAt: r.enrolledAt,
    learner: r.learnerId
      ? { id: r.learnerId, name: r.learnerName ?? "", email: r.learnerEmail }
      : null,
  }));
}

/** An enrollment's hours: totals, and APPROVED minutes per hour category (Stage 11.4). */
interface EnrollmentHours {
  totals: HourTotals;
  approvedByCategory: Partial<Record<HourCategory, number>>;
}

const NO_HOURS: EnrollmentHours = {
  totals: { approvedMinutes: 0, pendingMinutes: 0 },
  approvedByCategory: {},
};

/**
 * Approved and pending (submitted) minutes per enrollment, and approved minutes per category.
 * Only status 'approved' counts as approved: rejected, withdrawn and revoked never do.
 */
async function loadHours(
  tx: Tx,
  actor: OrgAccess,
  enrollmentIds: string[],
): Promise<Map<string, EnrollmentHours>> {
  const totals = new Map<string, EnrollmentHours>();
  if (enrollmentIds.length === 0) return totals;
  const rows = await tx
    .select({
      enrollmentId: hourEntries.enrollmentId,
      category: hourEntries.category,
      approvedMinutes: sql<number>`coalesce(sum(${hourEntries.minutes}) FILTER (WHERE ${hourEntries.status} = 'approved'), 0)::int`,
      pendingMinutes: sql<number>`coalesce(sum(${hourEntries.minutes}) FILTER (WHERE ${hourEntries.status} = 'submitted'), 0)::int`,
    })
    .from(hourEntries)
    .where(
      and(
        eq(hourEntries.organizationId, actor.org.id),
        inArray(hourEntries.enrollmentId, enrollmentIds),
      ),
    )
    .groupBy(hourEntries.enrollmentId, hourEntries.category);
  for (const r of rows) {
    const h = totals.get(r.enrollmentId) ?? {
      totals: { approvedMinutes: 0, pendingMinutes: 0 },
      approvedByCategory: {},
    };
    const approved = Number(r.approvedMinutes);
    h.totals.approvedMinutes += approved;
    h.totals.pendingMinutes += Number(r.pendingMinutes);
    if (approved > 0) h.approvedByCategory[r.category] = approved;
    totals.set(r.enrollmentId, h);
  }
  return totals;
}

async function loadCompletions(
  tx: Tx,
  actor: OrgAccess,
  enrollmentIds: string[],
): Promise<(CompletionRecord & { enrollmentId: string })[]> {
  if (enrollmentIds.length === 0) return [];
  return tx
    .select({
      id: completions.id,
      enrollmentId: completions.enrollmentId,
      kind: completions.kind,
      courseId: completions.courseId,
      moduleId: completions.moduleId,
      status: completions.status,
      note: completions.note,
      recordedAt: completions.recordedAt,
      recordedByUserId: completions.recordedByUserId,
      revokedAt: completions.revokedAt,
      revokedByUserId: completions.revokedByUserId,
    })
    .from(completions)
    .where(
      and(
        eq(completions.organizationId, actor.org.id),
        inArray(completions.enrollmentId, enrollmentIds),
      ),
    )
    .orderBy(asc(completions.recordedAt), asc(completions.id));
}

/**
 * Stage 11.4: per enrollment, the assessments with at least one NON-VOIDED PASSING attempt
 * (PostgreSQL's generated pass/fail - never recalculated). One query for all enrollments.
 * Staff RLS on assessment_attempts; the organization filter says the same.
 */
async function loadPassedAssessments(
  tx: Tx,
  actor: OrgAccess,
  enrollmentIds: string[],
): Promise<Map<string, Set<string>>> {
  const passed = new Map<string, Set<string>>();
  if (enrollmentIds.length === 0) return passed;
  const rows = await tx
    .selectDistinct({
      enrollmentId: assessmentAttempts.enrollmentId,
      assessmentId: assessmentAttempts.assessmentId,
    })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.organizationId, actor.org.id),
        inArray(assessmentAttempts.enrollmentId, enrollmentIds),
        eq(assessmentAttempts.status, "recorded"),
        eq(assessmentAttempts.passed, true),
      ),
    );
  for (const r of rows) {
    const set = passed.get(r.enrollmentId) ?? new Set<string>();
    set.add(r.assessmentId);
    passed.set(r.enrollmentId, set);
  }
  return passed;
}

const toCalculatorCompletion = (c: CompletionRecord): ProgressCompletion => ({
  kind: c.kind,
  courseId: c.courseId,
  moduleId: c.moduleId,
  status: c.status,
});

/** Everything for one cohort (or one enrollment of it), read in the current snapshot. */
async function loadProgress(
  tx: Tx,
  actor: OrgAccess,
  cohort: CohortInfo,
  now: Date,
  enrollmentId?: string,
) {
  // RequirementInfo fits the calculator's ProgressRequirement directly (ids are what count).
  const requirements = await loadRequirements(tx, actor, cohort.programId);
  const calcRequirements: ProgressRequirement[] = requirements;
  const rows = await loadEnrollments(tx, actor, cohort.id, enrollmentId);
  const ids = rows.map((r) => r.enrollmentId);
  const hours = await loadHours(tx, actor, ids);
  const allCompletions = await loadCompletions(tx, actor, ids);
  const passed = await loadPassedAssessments(tx, actor, ids);

  const learners: LearnerProgress[] = rows.map((r) => {
    const { totals: h, approvedByCategory } = hours.get(r.enrollmentId) ?? NO_HOURS;
    const own = allCompletions.filter((c) => c.enrollmentId === r.enrollmentId);
    return {
      enrollmentId: r.enrollmentId,
      learner: r.learner,
      status: r.status,
      enrolledAt: r.enrolledAt,
      hours: h,
      progress: calculateProgress(calcRequirements, h, own.map(toCalculatorCompletion), {
        passedAssessmentIds: passed.get(r.enrollmentId) ?? [],
        enrolledAt: r.enrolledAt,
        now,
        approvedMinutesByCategory: approvedByCategory,
      }),
    };
  });
  return {
    requirements,
    requirementsConfigured: calcRequirements.length > 0,
    learners,
    allCompletions,
  };
}

// ------------------------------------------------------------------------------ loaders

/** Progress of every learner in a cohort, plus the cohort summary. Staff only. */
export async function getCohortProgress(
  actor: OrgAccess,
  cohortId: string,
): Promise<CohortProgress> {
  requireStaff(actor);
  validId(cohortId, "Cohort");
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      const asOf = await snapshotTime(tx);
      const cohort = await loadCohort(tx, actor, cohortId);
      const { requirements, requirementsConfigured, learners } = await loadProgress(
        tx,
        actor,
        cohort,
        asOf,
      );
      return {
        cohort,
        asOf,
        requirements,
        summary: summarizeCohort(learners, { requirementsConfigured }),
        learners,
      };
    },
    SNAPSHOT,
  );
}

/** One enrollment's progress with item details and its completion history. Staff only. */
export async function getEnrollmentProgress(
  actor: OrgAccess,
  enrollmentId: string,
): Promise<EnrollmentProgress> {
  requireStaff(actor);
  validId(enrollmentId, "Enrollment");
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      const asOf = await snapshotTime(tx);
      const [ref] = await tx
        .select({ cohortId: enrollments.cohortId })
        .from(enrollments)
        .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.organizationId, actor.org.id)))
        .limit(1);
      if (!ref) throw new NotFoundError("Enrollment not found.");
      const cohort = await loadCohort(tx, actor, ref.cohortId);
      const { requirements, learners, allCompletions } = await loadProgress(
        tx,
        actor,
        cohort,
        asOf,
        enrollmentId,
      );
      const [enrollment] = learners;
      if (!enrollment) throw new NotFoundError("Enrollment not found.");
      const eligibility = await eligibilityFor(tx, actor.org.id, enrollmentId, enrollment.progress);
      return {
        cohort,
        asOf,
        requirements,
        enrollment,
        completions: allCompletions.map(({ enrollmentId: _e, ...c }) => c),
        eligibility,
      };
    },
    SNAPSHOT,
  );
}

// ------------------------------------------------------------------- learner (own) progress

export interface MyEnrollmentProgress {
  enrollmentId: string;
  status: EnrollmentStatus;
  enrolledAt: Date;
  /** null when the learner may not see it any more (e.g. after withdrawal). */
  cohort: Omit<CohortInfo, "programId"> | null;
  program: { id: string; name: string } | null;
  /**
   * false for an enrollment of an EARLIER membership: its details are not visible to the
   * learner any more (same rule as their hours), so there is no progress to show.
   */
  available: boolean;
  requirements: RequirementInfo[];
  hours: HourTotals;
  progress: ProgressResult | null;
  completions: CompletionRecord[];
  /** Stage 11.5: PostgreSQL's decision for THIS enrollment (null when not available). */
  eligibility: Eligibility | null;
}

export interface MyProgress {
  /** Database time of the snapshot (display only - not a version). */
  asOf: Date;
  /** The calling learner's enrollments in this organization, newest first. */
  enrollments: MyEnrollmentProgress[];
}

/**
 * The CALLING learner's own progress, for every one of their enrollments in this organization.
 * Learners only (records:view-own). Requirements come from app.my_progress_requirements
 * (drizzle/0016): learners still cannot read the requirement, course or module tables.
 */
export async function getMyProgress(actor: OrgAccess): Promise<MyProgress> {
  if (!hasPermission(actor.role, "records:view-own")) {
    throw new ForbiddenError("Only learners can view their own training progress.");
  }
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      const asOf = await snapshotTime(tx);
      // RLS: a learner sees only their own enrollments (and their cohort/program while
      // allowed); the explicit filters say the same.
      const rows = await tx
        .select({
          id: enrollments.id,
          status: enrollments.status,
          enrolledAt: enrollments.createdAt,
          cId: cohorts.id,
          cName: cohorts.name,
          cStatus: cohorts.status,
          cStart: cohorts.startDate,
          cEnd: cohorts.endDate,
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

      const ids = rows.map((r) => r.id);
      const hours = await loadHours(tx, actor, ids);
      const allCompletions = await loadCompletions(tx, actor, ids);

      const result: MyEnrollmentProgress[] = [];
      for (const r of rows) {
        const base = {
          enrollmentId: r.id,
          status: r.status,
          enrolledAt: r.enrolledAt,
          cohort:
            r.cId && r.cName && r.cStatus && r.cStart && r.cEnd
              ? {
                  id: r.cId,
                  name: r.cName,
                  status: r.cStatus,
                  startDate: r.cStart,
                  endDate: r.cEnd,
                }
              : null,
          program: r.pId && r.pName ? { id: r.pId, name: r.pName } : null,
        };
        const visible = await tx.execute<{ ok: boolean }>(
          sql`SELECT app.learner_can_view_hours(${actor.org.id}::uuid, ${r.id}::uuid) AS ok`,
        );
        if (visible.rows[0]?.ok !== true) {
          result.push({
            ...base,
            available: false,
            requirements: [],
            hours: { approvedMinutes: 0, pendingMinutes: 0 },
            progress: null,
            completions: [],
            eligibility: null,
          });
          continue;
        }
        const reqRows = await tx.execute<{
          id: string;
          kind: RequirementKind;
          min_minutes: number | null;
          course_id: string | null;
          course_name: string | null;
          module_id: string | null;
          module_name: string | null;
          assessment_id: string | null;
          assessment_title: string | null;
          min_days: number | null;
          assessment_passed: boolean | null;
          hour_category: HourCategory | null;
        }>(sql`SELECT * FROM app.my_progress_requirements(${actor.org.id}::uuid, ${r.id}::uuid)`);
        const requirements: RequirementInfo[] = reqRows.rows.map((q) => ({
          id: q.id,
          kind: q.kind,
          minMinutes: q.min_minutes,
          course: q.course_id ? { id: q.course_id, name: q.course_name ?? "" } : null,
          module: q.module_id ? { id: q.module_id, name: q.module_name ?? "" } : null,
          assessment: q.assessment_id
            ? { id: q.assessment_id, title: q.assessment_title ?? "" }
            : null,
          minDays: q.min_days,
          hourCategory: q.hour_category,
        }));
        // Learners cannot read attempts: the trusted function says, per assessment requirement,
        // whether THIS enrollment has a non-voided passing attempt.
        const passedAssessmentIds = reqRows.rows
          .filter((q) => q.assessment_id && q.assessment_passed === true)
          .map((q) => q.assessment_id as string);
        const { totals: h, approvedByCategory } = hours.get(r.id) ?? NO_HOURS;
        const own = allCompletions
          .filter((c) => c.enrollmentId === r.id)
          .map(({ enrollmentId: _e, ...c }) => c);
        const progress = calculateProgress(requirements, h, own.map(toCalculatorCompletion), {
          passedAssessmentIds,
          enrolledAt: r.enrolledAt,
          now: asOf,
          approvedMinutesByCategory: approvedByCategory,
        });
        result.push({
          ...base,
          available: true,
          requirements,
          hours: h,
          progress,
          completions: own,
          // Same transaction: the database decides; the explanation is checked against it.
          eligibility: await eligibilityFor(tx, actor.org.id, r.id, progress),
        });
      }
      return { asOf, enrollments: result };
    },
    SNAPSHOT,
  );
}
