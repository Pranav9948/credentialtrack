import "server-only";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import {
  assessmentAttemptScores,
  assessmentAttempts,
  assessmentCriteria,
  assessments,
  cohorts,
  enrollments,
  users,
  type AssessmentAttemptStatus,
  type ProgramStatus,
} from "@/server/db/schema";
import { ForbiddenError, NotFoundError } from "@/server/errors";
import { conflictFor, dbContext, idParam, optionalText, type OrgActor } from "./common";

/**
 * Assessment attempts (Stage 11.3). Design: docs/stage-11-design.md.
 *
 * - PostgreSQL calculates every result: the browser sends points per criterion only; totals,
 *   score % (rounded down) and pass/fail are generated columns (drizzle/0027).
 * - Writes ONLY through app.record_assessment_attempt / app.void_assessment_attempt. This module
 *   checks the obvious refusals first for clear messages; the database decides again.
 * - Staff read through RLS (whole organization). Learners read ONLY through
 *   app.my_assessment_attempts: their own results, points per criterion, no assessor note.
 */

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];
type Actor = OrgActor & { role: OrgAccess["role"] };

export interface AttemptScore {
  criterionId: string;
  name: string;
  points: number;
  maxPoints: number;
}

export interface StaffAttempt {
  id: string;
  assessmentId: string;
  attemptNumber: number;
  status: AssessmentAttemptStatus;
  totalPoints: number;
  possiblePoints: number;
  passMark: number;
  scorePercent: number;
  passed: boolean;
  note: string | null;
  recordedAt: Date;
  recordedBy: { id: string; name: string } | null;
  voidedAt: Date | null;
  voidedBy: { id: string; name: string } | null;
  voidReason: string | null;
  scores: AttemptScore[];
}

export interface EnrollmentAssessment {
  id: string;
  title: string;
  status: ProgramStatus;
  passMark: number;
  maxAttempts: number;
  possiblePoints: number;
  criteria: { id: string; position: number; name: string; maxPoints: number }[];
  /** Non-voided attempts (they count toward the limit). */
  attemptsUsed: number;
  attemptsLeft: number;
  /** At least one non-voided passing attempt (decision 3). */
  passed: boolean;
  attempts: StaffAttempt[];
}

export interface MyAttempt {
  id: string;
  assessmentId: string;
  assessmentTitle: string;
  attemptNumber: number;
  status: AssessmentAttemptStatus;
  totalPoints: number;
  possiblePoints: number;
  passMark: number;
  scorePercent: number;
  passed: boolean;
  recordedAt: Date;
  voidedAt: Date | null;
  scores: { name: string; points: number; maxPoints: number }[];
}

// --------------------------------------------------------------------------- validation

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export const recordAttemptSchema = z
  .object({
    scores: z
      .array(
        z
          .object({
            criterionId: idParam,
            points: z
              .number({ message: "Points must be whole numbers from 0 to the criterion maximum." })
              .int({ message: "Points must be whole numbers from 0 to the criterion maximum." })
              .min(0, { message: "Points must be whole numbers from 0 to the criterion maximum." })
              .max(1000, {
                message: "Points must be whole numbers from 0 to the criterion maximum.",
              }),
          })
          .strict(),
        { message: "Score every criterion." },
      )
      .min(1, { message: "Score every criterion." })
      .max(50, { message: "Score every criterion exactly once." })
      .refine((s) => new Set(s.map((x) => x.criterionId)).size === s.length, {
        message: "Score every criterion exactly once.",
      }),
    note: optionalText(1000, "Note", true).optional(),
  })
  .strict();
export type RecordAttemptInput = z.infer<typeof recordAttemptSchema>;

export const voidAttemptSchema = z
  .object({
    reason: z
      .string({ message: "Please give a reason for voiding this attempt." })
      .trim()
      .min(1, { message: "Please give a reason for voiding this attempt." })
      .max(1000, { message: "Reason must be 1000 characters or fewer." })
      .refine((v) => !CONTROL_CHARS.test(v), { message: "Reason contains invalid characters." }),
  })
  .strict();

const CONFLICTS = {
  assessment_attempts_number_key: {
    field: "scores",
    message:
      "Another attempt was just recorded for this learner. Refresh and check before recording again.",
  },
} as const;

const NOT_ALLOWED =
  "Only trainers of this learner's cohort, coordinators, admins and owners can record attempts.";

function validId(id: string, what: string): string {
  if (!idParam.safeParse(id).success) throw new NotFoundError(`${what} not found.`);
  return id;
}

const recorder = alias(users, "attempt_recorder");
const voider = alias(users, "attempt_voider");

/** Staff view of attempts (RLS: staff only), with scores and names, oldest first. */
async function loadAttempts(
  tx: Tx,
  actor: OrgActor,
  where: ReturnType<typeof and>,
): Promise<StaffAttempt[]> {
  const rows = await tx
    .select({
      id: assessmentAttempts.id,
      assessmentId: assessmentAttempts.assessmentId,
      attemptNumber: assessmentAttempts.attemptNumber,
      status: assessmentAttempts.status,
      totalPoints: assessmentAttempts.totalPoints,
      possiblePoints: assessmentAttempts.possiblePoints,
      passMark: assessmentAttempts.passMark,
      scorePercent: assessmentAttempts.scorePercent,
      passed: assessmentAttempts.passed,
      note: assessmentAttempts.note,
      recordedAt: assessmentAttempts.recordedAt,
      recordedById: recorder.id,
      recordedByName: recorder.name,
      voidedAt: assessmentAttempts.voidedAt,
      voidedById: voider.id,
      voidedByName: voider.name,
      voidReason: assessmentAttempts.voidReason,
    })
    .from(assessmentAttempts)
    .leftJoin(recorder, eq(recorder.id, assessmentAttempts.recordedByUserId))
    .leftJoin(voider, eq(voider.id, assessmentAttempts.voidedByUserId))
    .where(and(eq(assessmentAttempts.organizationId, actor.org.id), where))
    .orderBy(asc(assessmentAttempts.assessmentId), asc(assessmentAttempts.attemptNumber));
  if (rows.length === 0) return [];
  const scores = await tx
    .select({
      attemptId: assessmentAttemptScores.attemptId,
      criterionId: assessmentAttemptScores.criterionId,
      name: assessmentCriteria.name,
      position: assessmentCriteria.position,
      points: assessmentAttemptScores.points,
      maxPoints: assessmentAttemptScores.maxPoints,
    })
    .from(assessmentAttemptScores)
    .innerJoin(
      assessmentCriteria,
      and(
        eq(assessmentCriteria.organizationId, assessmentAttemptScores.organizationId),
        eq(assessmentCriteria.assessmentId, assessmentAttemptScores.assessmentId),
        eq(assessmentCriteria.id, assessmentAttemptScores.criterionId),
      ),
    )
    .where(
      and(
        eq(assessmentAttemptScores.organizationId, actor.org.id),
        inArray(
          assessmentAttemptScores.attemptId,
          rows.map((r) => r.id),
        ),
      ),
    )
    .orderBy(asc(assessmentCriteria.position));
  return rows.map(({ recordedById, recordedByName, voidedById, voidedByName, ...r }) => ({
    ...r,
    scorePercent: Number(r.scorePercent),
    passed: Boolean(r.passed),
    recordedBy: recordedById ? { id: recordedById, name: recordedByName ?? "" } : null,
    voidedBy: voidedById ? { id: voidedById, name: voidedByName ?? "" } : null,
    scores: scores
      .filter((s) => s.attemptId === r.id)
      .map((s) => ({
        criterionId: s.criterionId,
        name: s.name,
        points: s.points,
        maxPoints: s.maxPoints,
      })),
  }));
}

// -------------------------------------------------------------------------- staff view

/**
 * A learner's assessments and attempts (staff, enrollments:view): the program's ACTIVE
 * assessments plus archived ones that already have attempts for this enrollment.
 */
export async function listEnrollmentAssessments(
  actor: Actor,
  enrollmentId: string,
): Promise<EnrollmentAssessment[]> {
  if (!hasPermission(actor.role, "enrollments:view")) {
    throw new ForbiddenError("You do not have permission to view assessment results.");
  }
  validId(enrollmentId, "Enrollment");
  return withDbContext(dbContext(actor), async (tx) => {
    const [enr] = await tx
      .select({ programId: cohorts.programId })
      .from(enrollments)
      .innerJoin(
        cohorts,
        and(
          eq(cohorts.organizationId, enrollments.organizationId),
          eq(cohorts.id, enrollments.cohortId),
        ),
      )
      .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.organizationId, actor.org.id)))
      .limit(1);
    if (!enr) throw new NotFoundError("Enrollment not found.");
    const attempts = await loadAttempts(
      tx,
      actor,
      eq(assessmentAttempts.enrollmentId, enrollmentId),
    );
    const withAttempts = [...new Set(attempts.map((a) => a.assessmentId))];
    const list = await tx
      .select({
        id: assessments.id,
        title: assessments.title,
        status: assessments.status,
        passMark: assessments.passMark,
        maxAttempts: assessments.maxAttempts,
      })
      .from(assessments)
      .where(
        and(
          eq(assessments.organizationId, actor.org.id),
          eq(assessments.programId, enr.programId),
          withAttempts.length > 0
            ? or(eq(assessments.status, "active"), inArray(assessments.id, withAttempts))
            : eq(assessments.status, "active"),
        ),
      )
      .orderBy(asc(assessments.title), asc(assessments.id));
    const criteria =
      list.length === 0
        ? []
        : await tx
            .select({
              assessmentId: assessmentCriteria.assessmentId,
              id: assessmentCriteria.id,
              position: assessmentCriteria.position,
              name: assessmentCriteria.name,
              maxPoints: assessmentCriteria.maxPoints,
            })
            .from(assessmentCriteria)
            .where(
              and(
                eq(assessmentCriteria.organizationId, actor.org.id),
                inArray(
                  assessmentCriteria.assessmentId,
                  list.map((a) => a.id),
                ),
              ),
            )
            .orderBy(asc(assessmentCriteria.position));
    return list.map((a) => {
      const own = attempts.filter((t) => t.assessmentId === a.id);
      const counted = own.filter((t) => t.status === "recorded");
      const crit = criteria
        .filter((c) => c.assessmentId === a.id)
        .map((c) => ({ id: c.id, position: c.position, name: c.name, maxPoints: c.maxPoints }));
      return {
        ...a,
        possiblePoints: crit.reduce((s, c) => s + c.maxPoints, 0),
        criteria: crit,
        attemptsUsed: counted.length,
        attemptsLeft: Math.max(0, a.maxAttempts - counted.length),
        passed: counted.some((t) => t.passed),
        attempts: own,
      };
    });
  });
}

// ------------------------------------------------------------------------------ writes

/**
 * Record one attempt (app.record_assessment_attempt). Clear 403s first - the database checks the
 * same rules again, together with the attempt limit and every score.
 */
export async function recordAttempt(
  actor: Actor,
  enrollmentId: string,
  assessmentId: string,
  input: RecordAttemptInput,
): Promise<StaffAttempt> {
  validId(enrollmentId, "Enrollment");
  validId(assessmentId, "Assessment");
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [enr] = await tx
        .select({ userId: enrollments.userId })
        .from(enrollments)
        .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.organizationId, actor.org.id)))
        .limit(1);
      if (!enr) throw new NotFoundError("Enrollment not found.");
      if (enr.userId === actor.user.id) throw new ForbiddenError("You cannot assess yourself.");
      const allowed = await tx.execute<{ ok: boolean }>(
        sql`SELECT app.can_record_assessment(${actor.org.id}::uuid, ${enrollmentId}::uuid) AS ok`,
      );
      if (!allowed.rows[0]?.ok) throw new ForbiddenError(NOT_ALLOWED);
      const result = await tx.execute<{ id: string | null }>(
        sql`SELECT app.record_assessment_attempt(${actor.org.id}::uuid, ${enrollmentId}::uuid,
              ${assessmentId}::uuid, ${JSON.stringify(input.scores)}::jsonb,
              ${input.note ?? null}::text) AS id`,
      );
      const id = result.rows[0]?.id;
      if (!id) throw new NotFoundError("Assessment not found.");
      const [attempt] = await loadAttempts(tx, actor, eq(assessmentAttempts.id, id));
      return attempt;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/** Void an attempt with a reason (owner/admin/coordinator; app.void_assessment_attempt). */
export async function voidAttempt(
  actor: Actor,
  attemptId: string,
  reason: string,
): Promise<StaffAttempt> {
  validId(attemptId, "Attempt");
  if (!hasPermission(actor.role, "cohorts:manage")) {
    throw new ForbiddenError("Only coordinators, admins and owners can void attempts.");
  }
  return withDbContext(dbContext(actor), async (tx) => {
    const result = await tx.execute<{ id: string | null }>(
      sql`SELECT app.void_assessment_attempt(${actor.org.id}::uuid, ${attemptId}::uuid,
            ${reason}::text) AS id`,
    );
    const id = result.rows[0]?.id;
    if (!id) throw new NotFoundError("Attempt not found.");
    const [attempt] = await loadAttempts(tx, actor, eq(assessmentAttempts.id, id));
    return attempt;
  });
}

// ----------------------------------------------------------------------------- learner

/**
 * The CALLING learner's attempts for one of their own enrollments (app.my_assessment_attempts):
 * points per criterion, score, pass/fail, voided or not - never the assessor's note.
 */
export async function listMyAttempts(actor: OrgActor, enrollmentId: string): Promise<MyAttempt[]> {
  validId(enrollmentId, "Enrollment");
  return withDbContext(dbContext(actor), async (tx) => {
    const visible = await tx.execute<{ ok: boolean }>(
      sql`SELECT app.learner_can_view_hours(${actor.org.id}::uuid, ${enrollmentId}::uuid) AS ok`,
    );
    if (!visible.rows[0]?.ok) throw new NotFoundError("Enrollment not found.");
    const result = await tx.execute<{
      attempt_id: string;
      assessment_id: string;
      assessment_title: string;
      attempt_number: number;
      status: AssessmentAttemptStatus;
      total_points: number;
      possible_points: number;
      pass_mark: number;
      score_percent: number;
      passed: boolean;
      recorded_at: Date | string;
      voided_at: Date | string | null;
      scores: { name: string; points: number; maxPoints: number }[];
    }>(sql`SELECT * FROM app.my_assessment_attempts(${actor.org.id}::uuid, ${enrollmentId}::uuid)`);
    return result.rows.map((r) => ({
      id: r.attempt_id,
      assessmentId: r.assessment_id,
      assessmentTitle: r.assessment_title,
      attemptNumber: Number(r.attempt_number),
      status: r.status,
      totalPoints: Number(r.total_points),
      possiblePoints: Number(r.possible_points),
      passMark: Number(r.pass_mark),
      scorePercent: Number(r.score_percent),
      passed: r.passed,
      recordedAt: new Date(r.recorded_at),
      voidedAt: r.voided_at ? new Date(r.voided_at) : null,
      scores: r.scores,
    }));
  });
}
