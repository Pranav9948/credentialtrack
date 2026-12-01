import "server-only";
import type { EnrollmentStatus, RequirementKind } from "@/server/db/schema";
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
 *   required course score = 1 with an ACTIVE completion of it, else 0     met: score = 1
 *   required module score = 1 with an ACTIVE completion of it, else 0     met: score = 1
 *   percent  = floor(100 * sum(scores) / items)   - capped at 99 until every item is met
 *   complete = every item is met
 *   no requirements -> percent null, complete false ("No requirements configured")
 * Only APPROVED minutes count; pending, rejected and withdrawn hours never do.
 */

/** A requirement as the calculator needs it. `Requirement` from requirements.ts fits as is. */
export type ProgressRequirement = Pick<Requirement, "id" | "kind" | "minMinutes"> & {
  course: { id: string } | null;
  module: { id: string } | null;
};

/** A recorded completion (the completions table arrives in Stage 8.2). */
export interface ProgressCompletion {
  kind: Exclude<RequirementKind, "min_hours">;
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
  /** min_hours only. */
  approvedMinutes?: number;
  requiredMinutes?: number;
  /** course / module requirements only. */
  courseId?: string;
  moduleId?: string;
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

/**
 * Progress of one learner (one enrollment).
 * @param requirements  the program's ACTIVE requirements (removed ones must not be passed)
 * @param approvedMinutes approved minutes of this enrollment, or its HourTotals (only the
 *                        approved part is used)
 * @param completions   this enrollment's completions (active and revoked)
 */
export function calculateProgress(
  requirements: readonly ProgressRequirement[],
  approvedMinutes: number | HourTotals,
  completions: readonly ProgressCompletion[],
): ProgressResult {
  const approved = approvedFrom(approvedMinutes);
  const active = completions.filter((c) => c.status === "active");
  const items: RequirementProgress[] = requirements.map((r) => {
    switch (r.kind) {
      case "min_hours": {
        const required = r.minMinutes;
        if (required === null || !Number.isFinite(required) || required <= 0) {
          throw new Error(`Requirement ${r.id}: minimum hours must be a positive number`);
        }
        return {
          requirementId: r.id,
          kind: r.kind,
          score: Math.min(approved / required, 1),
          met: approved >= required,
          approvedMinutes: approved,
          requiredMinutes: required,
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
