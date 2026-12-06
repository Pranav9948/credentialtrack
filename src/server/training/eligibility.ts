import "server-only";
import { sql } from "drizzle-orm";
import type { withDbContext } from "@/server/db/context";
import type { EnrollmentStatus, HourCategory, RequirementKind } from "@/server/db/schema";
import { logger } from "@/server/log/logger";
import { DAY_MS, type ProgressResult } from "./progress-calc";

/**
 * Eligibility (Stage 11.5). PostgreSQL DECIDES: app.evaluate_eligibility (drizzle/0029) evaluates
 * every active requirement of the enrollment's programme from database rows and returns the
 * overall result. This module only:
 *   1. loads that result (inside the caller's transaction - the same snapshot as the progress
 *      inputs), and
 *   2. checks that the application's explanation (calculateProgress on the same data) agrees,
 *      requirement by requirement. A disagreement is a CONSISTENCY ERROR: it is logged and the
 *      screens show "could not be confirmed" instead of a verdict - never a silent contradiction.
 * Nothing here can make an enrollment eligible: `eligible` is copied from the database.
 */

export const ELIGIBILITY_REASONS = [
  "eligible",
  "requirements_not_met",
  "withdrawn",
  "no_requirements",
] as const;
export type EligibilityReason = (typeof ELIGIBILITY_REASONS)[number];

/** One requirement as PostgreSQL evaluated it. Values are exact whole numbers. */
export interface EligibilityItem {
  requirementId: string;
  kind: RequirementKind;
  met: boolean;
  /**
   * min_hours / category_hours: approved minutes; pass_assessment / course / module: 1 or 0;
   * minimum_programme_duration: elapsed milliseconds.
   */
  current: number;
  /** Minutes; 1; or required milliseconds (days x 86 400 000). */
  required: number;
  hourCategory: HourCategory | null;
  courseId: string | null;
  moduleId: string | null;
  assessmentId: string | null;
}

export interface EligibilityEvaluation {
  enrollmentId: string;
  status: EnrollmentStatus;
  /** THE decision (from PostgreSQL). */
  eligible: boolean;
  reason: EligibilityReason;
  items: EligibilityItem[];
}

export interface Eligibility {
  evaluation: EligibilityEvaluation;
  /** false when the explanation disagrees with the database: show no verdict. */
  consistent: boolean;
  problems: string[];
}

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

interface Row extends Record<string, unknown> {
  enrollment_id: string;
  enrollment_status: EnrollmentStatus;
  eligible: boolean;
  reason: string;
  requirement_id: string | null;
  kind: RequirementKind | null;
  met: boolean | null;
  current_value: string | number | null;
  required_value: string | number | null;
  hour_category: HourCategory | null;
  course_id: string | null;
  module_id: string | null;
  assessment_id: string | null;
}

/** Whole number from a bigint column (pg returns text); refuses anything else. */
function whole(value: string | number | null, what: string): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (n === null || !Number.isSafeInteger(n)) throw new Error(`Eligibility: invalid ${what}`);
  return n;
}

/** Turns the function's rows into one evaluation (pure; exported for tests). */
export function toEvaluation(rows: readonly Row[]): EligibilityEvaluation | null {
  if (rows.length === 0) return null;
  const [first] = rows;
  if (!(ELIGIBILITY_REASONS as readonly string[]).includes(first.reason)) {
    throw new Error(`Eligibility: unknown reason ${first.reason}`);
  }
  const items: EligibilityItem[] = rows
    .filter((r) => r.requirement_id !== null)
    .map((r) => ({
      requirementId: r.requirement_id as string,
      kind: r.kind as RequirementKind,
      met: r.met === true,
      current: whole(r.current_value, "current value"),
      required: whole(r.required_value, "required value"),
      hourCategory: r.hour_category,
      courseId: r.course_id,
      moduleId: r.module_id,
      assessmentId: r.assessment_id,
    }));
  return {
    enrollmentId: first.enrollment_id,
    status: first.enrollment_status,
    eligible: first.eligible === true,
    reason: first.reason as EligibilityReason,
    items,
  };
}

/**
 * The database's evaluation of one enrollment, or null when the caller may not see it (the
 * function returns no rows for another organization, another learner or an unknown id).
 * The organization comes from the signed-in session (`orgId` = actor.org.id), never the browser.
 */
export async function loadEligibility(
  tx: Tx,
  orgId: string,
  enrollmentId: string,
): Promise<EligibilityEvaluation | null> {
  const result = await tx.execute<Row>(
    sql`SELECT * FROM app.evaluate_eligibility(${orgId}::uuid, ${enrollmentId}::uuid)`,
  );
  return toEvaluation(result.rows);
}

/**
 * Compares the database evaluation with the application's explanation (calculateProgress on the
 * same data). Returns the problems found; an empty list means they agree.
 */
export function checkEligibilityConsistency(
  evaluation: EligibilityEvaluation,
  progress: ProgressResult | null,
): string[] {
  const problems: string[] = [];
  const explained = progress?.items ?? [];
  if (explained.length !== evaluation.items.length) {
    problems.push(
      `requirement count: database ${evaluation.items.length}, explanation ${explained.length}`,
    );
  }
  for (const d of evaluation.items) {
    const t = explained.find((i) => i.requirementId === d.requirementId);
    if (!t) {
      problems.push(`${d.requirementId}: missing from the explanation`);
      continue;
    }
    if (t.kind !== d.kind) problems.push(`${d.requirementId}: kind ${d.kind} vs ${t.kind}`);
    if (t.met !== d.met) {
      problems.push(
        `${d.requirementId} (${d.kind}): database met=${d.met}, explanation met=${t.met}`,
      );
    }
    switch (d.kind) {
      case "min_hours":
      case "category_hours":
        if (t.approvedMinutes !== d.current || t.requiredMinutes !== d.required) {
          problems.push(
            `${d.requirementId} (${d.kind}): database ${d.current}/${d.required} min, explanation ${t.approvedMinutes}/${t.requiredMinutes} min`,
          );
        }
        break;
      case "minimum_programme_duration":
        if (t.elapsedMs !== d.current || (t.requiredDays ?? 0) * DAY_MS !== d.required) {
          problems.push(
            `${d.requirementId} (${d.kind}): database ${d.current}/${d.required} ms, explanation ${t.elapsedMs}/${(t.requiredDays ?? 0) * DAY_MS} ms`,
          );
        }
        break;
      default:
        if ((t.met ? 1 : 0) !== d.current) {
          problems.push(`${d.requirementId} (${d.kind}): database value ${d.current}`);
        }
    }
  }
  for (const t of explained) {
    if (!evaluation.items.some((d) => d.requirementId === t.requirementId)) {
      problems.push(`${t.requirementId}: not evaluated by the database`);
    }
  }
  const expected =
    evaluation.status !== "withdrawn" && explained.length > 0 && progress?.complete === true;
  if (expected !== evaluation.eligible) {
    problems.push(`overall: database eligible=${evaluation.eligible}, explanation ${expected}`);
  }
  return problems;
}

/**
 * Loads the database decision and checks the explanation against it (same transaction).
 * Inconsistencies are logged (ids and kinds only - no personal data) and reported.
 */
export async function eligibilityFor(
  tx: Tx,
  orgId: string,
  enrollmentId: string,
  progress: ProgressResult | null,
): Promise<Eligibility | null> {
  const evaluation = await loadEligibility(tx, orgId, enrollmentId);
  if (!evaluation) return null;
  const problems = checkEligibilityConsistency(evaluation, progress);
  if (problems.length > 0) {
    logger.error(
      { event: "eligibility.inconsistent", orgId, enrollmentId, problems },
      "Eligibility explanation disagrees with the database",
    );
  }
  return { evaluation, consistent: problems.length === 0, problems };
}
