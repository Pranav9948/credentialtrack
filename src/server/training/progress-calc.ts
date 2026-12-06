import "server-only";
import type { EnrollmentStatus, HourCategory, RequirementKind } from "@/server/db/schema";
import type { HourTotals } from "./hours";
import type { Requirement } from "./requirements";

/**
 * Progress calculator (Stage 8.1): PURE functions - no database, no I/O. The loaders (Stage 8.4)
 * read the data from PostgreSQL and call these; PostgreSQL stays the only source of truth.
 *
 * This is PROGRESS, not an eligibility or certification decision.
 *
 * Formula (per enrollment), over the program's ACTIVE requirements, each one item, equal weight:
 *   minimum hours   score = min(approvedMinutes / requiredMinutes, 1)   met: approved >= required
 *   category hours  the same, with the approved minutes of ONE hour category (Stage 11.4)
 *   required course score = 1 with an ACTIVE completion of it, else 0     met: score = 1
 *   required module score = 1 with an ACTIVE completion of it, else 0     met: score = 1
 *   pass assessment score = 1 with a NON-VOIDED PASSING attempt of it, else 0 (Stage 11.4;
 *                   pass/fail is PostgreSQL's generated column - never recalculated here)
 *   minimum duration score = min(elapsed / required, 1)                    met: elapsed >= required
 *                   (Stage 11.4) elapsed = now - enrollment date, both from the DATABASE;
 *                   one day = exactly 24 hours (no time zones, no calendar arithmetic)
 *   percent  = floor(100 * sum(scores) / items)   - capped at 99 until every item is met
 *   complete = every item is met
 *   no requirements -> percent null, complete false ("No requirements configured")
 * Only APPROVED minutes count; pending, rejected and withdrawn hours never do.
 */

/** A requirement as the calculator needs it. `Requirement` from requirements.ts fits as is. */
export type ProgressRequirement = Pick<Requirement, "id" | "kind" | "minMinutes"> & {
  course: { id: string } | null;
  module: { id: string } | null;
  /** pass_assessment only (Stage 11.4). */
  assessment?: { id: string } | null;
  /** minimum_programme_duration only (Stage 11.4): whole days. */
  minDays?: number | null;
  /** category_hours only (Stage 11.4): the hour category (minMinutes is the minimum). */
  hourCategory?: HourCategory | null;
};

/**
 * Stage 11.4 inputs for the new kinds - all read from PostgreSQL by the loaders, never from
 * the browser. Only needed when the program has such requirements.
 */
export interface ProgressContext {
  /** Assessments THIS enrollment has a non-voided passing attempt of. */
  passedAssessmentIds?: Iterable<string>;
  /** The enrollment date (enrollments.created_at). */
  enrolledAt?: Date;
  /** Database time of the loader's snapshot. */
  now?: Date;
  /** APPROVED minutes of this enrollment per hour category (missing category = 0). */
  approvedMinutesByCategory?: Partial<Record<HourCategory, number>>;
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/** A recorded completion (the completions table arrives in Stage 8.2). */
export interface ProgressCompletion {
  kind: "course" | "module";
  courseId: string;
  moduleId: string | null;
  /** Revoked completions are kept as history but never count. */
  status: "active" | "revoked";
}

export interface RequirementProgress {
  requirementId: string;
  kind: RequirementKind;
  /** 0..1 (partial only for minimum hours). */
  score: number;
  met: boolean;
  /** min_hours and category_hours. */
  approvedMinutes?: number;
  requiredMinutes?: number;
  /** category_hours only. */
  hourCategory?: HourCategory;
  /** course / module requirements only. */
  courseId?: string;
  moduleId?: string;
  /** pass_assessment only. */
  assessmentId?: string;
  /** minimum_programme_duration only: exact elapsed milliseconds (never negative). */
  elapsedMs?: number;
  /** minimum_programme_duration only: whole days elapsed (rounded down) and required. */
  elapsedDays?: number;
  requiredDays?: number;
  /** minimum_programme_duration only: when it is (or was) met - enrollment date + required days. */
  metAt?: Date;
}

export interface ProgressResult {
  /** false when the program has no (active) requirements. */
  applicable: boolean;
  /** 0..100, or null when not applicable. 100 only when complete. */
  percent: number | null;
  complete: boolean;
  metCount: number;
  totalCount: number;
  items: RequirementProgress[];
}

/** Guards against floating-point results such as 69.99999999999999 for 70%. */
const EPSILON = 1e-9;

/** Approved minutes from a number or from HourTotals - pending minutes are never used. */
function approvedFrom(hours: number | HourTotals): number {
  const minutes = typeof hours === "number" ? hours : hours.approvedMinutes;
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
}

/** Minimum-hours scoring, shared by min_hours (all approved minutes) and category_hours. */
function hoursProgress(
  r: ProgressRequirement,
  approved: number,
): Pick<RequirementProgress, "score" | "met" | "approvedMinutes" | "requiredMinutes"> {
  const required = r.minMinutes;
  if (required === null || !Number.isFinite(required) || required <= 0) {
    throw new Error(`Requirement ${r.id}: minimum hours must be a positive number`);
  }
  return {
    score: Math.min(approved / required, 1),
    met: approved >= required,
    approvedMinutes: approved,
    requiredMinutes: required,
  };
}

/**
 * Progress of one learner (one enrollment).
 * @param requirements  the program's ACTIVE requirements (removed ones must not be passed)
 * @param approvedMinutes approved minutes of this enrollment, or its HourTotals (only the
 *                        approved part is used)
 * @param completions   this enrollment's completions (active and revoked)
 * @param context       Stage 11.4: passed assessments, enrollment date, database time and
 *                      approved minutes per hour category
 */
export function calculateProgress(
  requirements: readonly ProgressRequirement[],
  approvedMinutes: number | HourTotals,
  completions: readonly ProgressCompletion[],
  context: ProgressContext = {},
): ProgressResult {
  const approved = approvedFrom(approvedMinutes);
  const active = completions.filter((c) => c.status === "active");
  const passed = new Set(context.passedAssessmentIds ?? []);
  const items: RequirementProgress[] = requirements.map((r) => {
    switch (r.kind) {
      case "min_hours":
        return { requirementId: r.id, kind: r.kind, ...hoursProgress(r, approved) };
      case "category_hours": {
        const category = r.hourCategory;
        if (!category) throw new Error(`Requirement ${r.id}: hour category is missing`);
        const inCategory = approvedFrom(context.approvedMinutesByCategory?.[category] ?? 0);
        return {
          requirementId: r.id,
          kind: r.kind,
          hourCategory: category,
          ...hoursProgress(r, inCategory),
        };
      }
      case "course": {
        if (!r.course) throw new Error(`Requirement ${r.id}: course is missing`);
        const courseId = r.course.id;
        const met = active.some((c) => c.kind === "course" && c.courseId === courseId);
        return { requirementId: r.id, kind: r.kind, score: met ? 1 : 0, met, courseId };
      }
      case "module": {
        if (!r.module) throw new Error(`Requirement ${r.id}: module is missing`);
        const moduleId = r.module.id;
        const met = active.some((c) => c.kind === "module" && c.moduleId === moduleId);
        return { requirementId: r.id, kind: r.kind, score: met ? 1 : 0, met, moduleId };
      }
      case "pass_assessment": {
        if (!r.assessment) throw new Error(`Requirement ${r.id}: assessment is missing`);
        const assessmentId = r.assessment.id;
        const met = passed.has(assessmentId);
        return { requirementId: r.id, kind: r.kind, score: met ? 1 : 0, met, assessmentId };
      }
      case "minimum_programme_duration": {
        const days = r.minDays;
        if (days === null || days === undefined || !Number.isInteger(days) || days <= 0) {
          throw new Error(`Requirement ${r.id}: minimum duration must be a positive whole number`);
        }
        const { enrolledAt, now } = context;
        if (!enrolledAt || !now || !Number.isFinite(+enrolledAt) || !Number.isFinite(+now)) {
          throw new Error(`Requirement ${r.id}: enrollment date and database time are needed`);
        }
        const elapsedMs = Math.max(now.getTime() - enrolledAt.getTime(), 0);
        const requiredMs = days * DAY_MS;
        return {
          requirementId: r.id,
          kind: r.kind,
          score: Math.min(elapsedMs / requiredMs, 1),
          met: elapsedMs >= requiredMs,
          elapsedMs,
          elapsedDays: Math.floor(elapsedMs / DAY_MS),
          requiredDays: days,
          metAt: new Date(enrolledAt.getTime() + requiredMs),
        };
      }
    }
  });

  if (items.length === 0) {
    return { applicable: false, percent: null, complete: false, metCount: 0, totalCount: 0, items };
  }
  const metCount = items.filter((i) => i.met).length;
  const complete = metCount === items.length;
  const raw = Math.floor(
    (100 * items.reduce((sum, i) => sum + i.score, 0)) / items.length + EPSILON,
  );
  return {
    applicable: true,
    percent: complete ? 100 : Math.min(raw, 99),
    complete,
    metCount,
    totalCount: items.length,
    items,
  };
}

/** One learner row as summarizeCohort needs it. */
export interface CohortLearnerProgress {
  enrollmentId: string;
  status: EnrollmentStatus;
  progress: ProgressResult;
  hours: HourTotals;
}

export interface CohortSummary {
  activeLearners: number;
  completedLearners: number;
  withdrawnLearners: number;
  /** Does the program have requirements? (false: progress is "not applicable"). */
  requirementsConfigured: boolean;
  /** Mean percent of ACTIVE learners; null with no requirements or no active learners. */
  averagePercent: number | null;
  /** ACTIVE learners with every requirement met; null with no requirements. */
  allRequirementsMet: number | null;
  /** Totals over active and completed enrollments (withdrawn excluded). */
  approvedMinutes: number;
  pendingMinutes: number;
}

/**
 * Cohort summary. Withdrawn learners are counted but excluded from every average and total;
 * completed learners are counted separately and excluded from the averages.
 * @param options.requirementsConfigured whether the program has requirements - needed when the
 *        cohort has no learners (otherwise it is taken from the learners' progress).
 */
export function summarizeCohort(
  learners: readonly CohortLearnerProgress[],
  options: { requirementsConfigured?: boolean } = {},
): CohortSummary {
  const active = learners.filter((l) => l.status === "active");
  const counted = learners.filter((l) => l.status !== "withdrawn");
  const requirementsConfigured =
    options.requirementsConfigured ?? learners.some((l) => l.progress.applicable);

  const percents = active.map((l) => l.progress.percent).filter((p): p is number => p !== null);
  const averagePercent =
    requirementsConfigured && percents.length > 0
      ? Math.floor(percents.reduce((sum, p) => sum + p, 0) / percents.length + EPSILON)
      : null;

  return {
    activeLearners: active.length,
    completedLearners: learners.filter((l) => l.status === "completed").length,
    withdrawnLearners: learners.filter((l) => l.status === "withdrawn").length,
    requirementsConfigured,
    averagePercent,
    allRequirementsMet: requirementsConfigured
      ? active.filter((l) => l.progress.complete).length
      : null,
    approvedMinutes: counted.reduce((sum, l) => sum + approvedFrom(l.hours), 0),
    pendingMinutes: counted.reduce(
      (sum, l) => sum + (Number.isFinite(l.hours.pendingMinutes) ? l.hours.pendingMinutes : 0),
      0,
    ),
  };
}
