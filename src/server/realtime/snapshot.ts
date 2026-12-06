import "server-only";
import { z } from "zod";
import { ENROLLMENT_STATUSES, HOUR_CATEGORIES, REQUIREMENT_KINDS } from "@/server/db/schema";
import {
  calculateProgress,
  summarizeCohort,
  type CohortSummary,
} from "@/server/training/progress-calc";

/**
 * Progress snapshots (Stage 8.7): the bounded, DERIVED view of one cohort's progress that the
 * publisher sends to the real-time store. PostgreSQL stays the source of truth; the numbers come
 * from the existing calculator. Deliberately NO names, e-mails, notes or user ids - learners
 * are identified only by their enrollment id.
 */

/** Exactly the approved snapshot fields. */
export interface ProgressSnapshot {
  orgId: string;
  cohortId: string;
  /** Per-cohort counter from PostgreSQL; a receiver keeps only a HIGHER revision. */
  revision: number;
  /** When the server built it (display only - ordering uses `revision`). */
  computedAt: string;
  summary: CohortSummary;
  learners: {
    enrollmentId: string;
    status: (typeof ENROLLMENT_STATUSES)[number];
    percent: number | null;
    complete: boolean;
    metCount: number;
    totalCount: number;
    approvedMinutes: number;
    pendingMinutes: number;
  }[];
}

/** Shape of app.cohort_progress_inputs (drizzle/0017) - validated before use. */
export const cohortProgressInputsSchema = z.object({
  revision: z.coerce.number().int().min(0),
  /** Stage 11.4 (drizzle/0028): database time of the read - minimum duration counts to here. */
  asOf: z.coerce.date().optional(),
  requirements: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(REQUIREMENT_KINDS),
      minMinutes: z.number().int().nullable(),
      courseId: z.string().nullable(),
      moduleId: z.string().nullable(),
      assessmentId: z.string().nullable().optional(),
      minDays: z.number().int().nullable().optional(),
      hourCategory: z.enum(HOUR_CATEGORIES).nullable().optional(),
    }),
  ),
  enrollments: z.array(
    z.object({
      id: z.string(),
      status: z.enum(ENROLLMENT_STATUSES),
      enrolledAt: z.coerce.date().optional(),
      approvedMinutes: z.coerce.number().int().min(0),
      pendingMinutes: z.coerce.number().int().min(0),
      /** Stage 11.4: APPROVED minutes per hour category (absent category = 0). */
      approvedByCategory: z
        .partialRecord(z.enum(HOUR_CATEGORIES), z.coerce.number().int().min(0))
        .optional(),
    }),
  ),
  completions: z.array(
    z.object({
      enrollmentId: z.string(),
      kind: z.enum(["course", "module"]),
      courseId: z.string(),
      moduleId: z.string().nullable(),
      status: z.enum(["active", "revoked"]),
    }),
  ),
  /** Stage 11.4: (enrollment, assessment) pairs with a non-voided passing attempt. */
  passedAssessments: z
    .array(z.object({ enrollmentId: z.string(), assessmentId: z.string() }))
    .optional(),
});
export type CohortProgressInputs = z.infer<typeof cohortProgressInputsSchema>;

/** Builds the snapshot with the SAME calculator as the progress pages (no second formula). */
export function buildCohortSnapshot(
  orgId: string,
  cohortId: string,
  inputs: CohortProgressInputs,
  computedAt: Date = new Date(),
): ProgressSnapshot {
  const requirements = inputs.requirements.map((r) => ({
    id: r.id,
    kind: r.kind,
    minMinutes: r.minMinutes,
    course: r.courseId ? { id: r.courseId } : null,
    module: r.moduleId ? { id: r.moduleId } : null,
    assessment: r.assessmentId ? { id: r.assessmentId } : null,
    minDays: r.minDays ?? null,
    hourCategory: r.hourCategory ?? null,
  }));
  // Minimum duration counts to the DATABASE time of the read (fallback: build time).
  const now = inputs.asOf ?? computedAt;
  const rows = inputs.enrollments.map((e) => {
    const hours = { approvedMinutes: e.approvedMinutes, pendingMinutes: e.pendingMinutes };
    const progress = calculateProgress(
      requirements,
      hours,
      inputs.completions
        .filter((c) => c.enrollmentId === e.id)
        .map(({ kind, courseId, moduleId, status }) => ({ kind, courseId, moduleId, status })),
      {
        passedAssessmentIds: (inputs.passedAssessments ?? [])
          .filter((x) => x.enrollmentId === e.id)
          .map((x) => x.assessmentId),
        enrolledAt: e.enrolledAt,
        now,
        approvedMinutesByCategory: e.approvedByCategory ?? {},
      },
    );
    return { enrollmentId: e.id, status: e.status, hours, progress };
  });
  return {
    orgId,
    cohortId,
    revision: inputs.revision,
    computedAt: computedAt.toISOString(),
    summary: summarizeCohort(rows, { requirementsConfigured: requirements.length > 0 }),
    learners: rows.map((r) => ({
      enrollmentId: r.enrollmentId,
      status: r.status,
      percent: r.progress.percent,
      complete: r.progress.complete,
      metCount: r.progress.metCount,
      totalCount: r.progress.totalCount,
      approvedMinutes: r.hours.approvedMinutes,
      pendingMinutes: r.hours.pendingMinutes,
    })),
  };
}
