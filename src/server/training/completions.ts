import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  auditEvents,
  completions,
  courses,
  enrollments,
  modules,
  type CompletionKind,
  type CompletionStatus,
  type EnrollmentStatus,
} from "@/server/db/schema";
import { ForbiddenError, NotFoundError, RuleViolationError } from "@/server/errors";
import { conflictFor, dbContext, idParam, optionalText, type OrgActor } from "./common";

/**
 * Completions (Stage 8.3): staff record that a learner completed a required course or module
 * (decision B), and revoke such a record. Never deleted: revoked rows stay as history.
 *
 * Who (decision C; enforced again by RLS + app.can_record_completion + the guard in
 * drizzle/0015_completions.sql): owner, admin and coordinator for any enrollment of the
 * organization; assessors only for cohorts where they have an ACTIVE trainer assignment.
 * The organization, learner and acting user always come from the verified session and the
 * database - never from the request.
 *
 * Lock order: enrollment -> completion (app.lock_enrollment_for_completion, then the row).
 */

export interface Completion {
  id: string;
  enrollmentId: string;
  learnerUserId: string;
  kind: CompletionKind;
  courseId: string;
  moduleId: string | null;
  status: CompletionStatus;
  note: string | null;
  recordedByUserId: string | null;
  recordedAt: Date;
  revokedByUserId: string | null;
  revokedAt: Date | null;
}

const columns = {
  id: completions.id,
  enrollmentId: completions.enrollmentId,
  learnerUserId: completions.learnerUserId,
  kind: completions.kind,
  courseId: completions.courseId,
  moduleId: completions.moduleId,
  status: completions.status,
  note: completions.note,
  recordedByUserId: completions.recordedByUserId,
  recordedAt: completions.recordedAt,
  revokedByUserId: completions.revokedByUserId,
  revokedAt: completions.revokedAt,
};

// ------------------------------------------------------------------------- validation

const noteField = optionalText(1000, "Note", true).optional();

/**
 * A course completion names the course; a module completion names ONLY the module (its course
 * is read from the database, never trusted from the request).
 */
export const recordCompletionSchema = z.discriminatedUnion(
  "kind",
  [
    z.object({ kind: z.literal("course"), courseId: idParam, note: noteField }).strict(),
    z.object({ kind: z.literal("module"), moduleId: idParam, note: noteField }).strict(),
  ],
  { error: "Choose a course or a module." },
);
export type RecordCompletionInput = z.infer<typeof recordCompletionSchema>;

const CONFLICTS = {
  completions_active_course_key: {
    field: "courseId",
    message: "This course is already marked as completed for this learner.",
  },
  completions_active_module_key: {
    field: "moduleId",
    message: "This module is already marked as completed for this learner.",
  },
} as const;

const enrollmentNotFound = () => new NotFoundError("Enrollment not found.");
const completionNotFound = () => new NotFoundError("Completion not found.");
const NOT_TRAINER =
  "You can only record or revoke completions for cohorts where you are an assigned trainer.";
const NOT_ACTIVE = "Completions can only be recorded for active enrollments.";
const FROZEN = "Completions of completed or withdrawn enrollments cannot be changed.";
const ALREADY_REVOKED = "Revoked completions cannot be changed.";

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

/**
 * Locks the enrollment FIRST (FOR SHARE, via the security-definer helper, which also checks the
 * caller may record/revoke completions on it) and returns its status. Distinguishes "you may
 * see it but are not its trainer" (403) from "no such enrollment here" (404).
 */
async function lockEnrollment(
  tx: Tx,
  actor: OrgActor,
  enrollmentId: string,
): Promise<{ status: EnrollmentStatus; learnerUserId: string }> {
  const result = await tx.execute<{ status: EnrollmentStatus | null }>(
    sql`SELECT app.lock_enrollment_for_completion(${actor.org.id}::uuid, ${enrollmentId}::uuid) AS status`,
  );
  const status = result.rows[0]?.status ?? null;
  // Visible to the caller? (staff see the organization's enrollments; RLS filters the rest.)
  const [visible] = await tx
    .select({ userId: enrollments.userId })
    .from(enrollments)
    .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.organizationId, actor.org.id)))
    .limit(1);
  if (!visible) throw enrollmentNotFound();
  if (status === null) throw new ForbiddenError(NOT_TRAINER);
  return { status, learnerUserId: visible.userId };
}

async function audit(
  tx: Tx,
  actor: OrgActor,
  action: "completion.recorded" | "completion.revoked",
  row: Pick<Completion, "id" | "enrollmentId" | "learnerUserId" | "kind" | "courseId" | "moduleId">,
) {
  // Never the note: it may contain personal details.
  await tx.insert(auditEvents).values({
    organizationId: actor.org.id,
    actorUserId: actor.user.id,
    action,
    targetType: "completion",
    targetId: row.id,
    details: {
      enrollmentId: row.enrollmentId,
      learnerUserId: row.learnerUserId,
      kind: row.kind,
      courseId: row.courseId,
      moduleId: row.moduleId,
    },
  });
}

// ----------------------------------------------------------------------------- writes

/** Records a course or module completion for an ACTIVE enrollment. Audit: completion.recorded. */
export async function recordCompletion(
  actor: OrgActor,
  enrollmentId: string,
  input: RecordCompletionInput,
): Promise<Completion> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const enrollment = await lockEnrollment(tx, actor, enrollmentId);
      if (enrollment.status !== "active") throw new RuleViolationError(NOT_ACTIVE);

      // Resolve the course (and, for a module, its course) inside this organization.
      let courseId: string;
      let moduleId: string | null = null;
      if (input.kind === "module") {
        const [mod] = await tx
          .select({ courseId: modules.courseId })
          .from(modules)
          .where(and(eq(modules.id, input.moduleId), eq(modules.organizationId, actor.org.id)))
          .limit(1);
        if (!mod) throw new NotFoundError("Module not found.");
        courseId = mod.courseId;
        moduleId = input.moduleId;
      } else {
        const [course] = await tx
          .select({ id: courses.id })
          .from(courses)
          .where(and(eq(courses.id, input.courseId), eq(courses.organizationId, actor.org.id)))
          .limit(1);
        if (!course) throw new NotFoundError("Course not found.");
        courseId = course.id;
      }

      // The guard re-checks everything under the lock (program, archived, active enrollment)
      // and sets learner, recorder and time itself.
      const [row] = await tx
        .insert(completions)
        .values({
          organizationId: actor.org.id,
          enrollmentId,
          learnerUserId: enrollment.learnerUserId,
          kind: input.kind,
          courseId,
          moduleId,
          note: input.note ?? null,
          recordedByUserId: actor.user.id,
        })
        .returning(columns);
      await audit(tx, actor, "completion.recorded", row);
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/**
 * Revokes an ACTIVE completion (kept as history). Lock order: enrollment, then the completion.
 * Audit: completion.revoked.
 */
export async function revokeCompletion(actor: OrgActor, completionId: string): Promise<Completion> {
  return withDbContext(dbContext(actor), async (tx) => {
    // enrollment_id never changes, so it can be read before taking any lock.
    const [ref] = await tx
      .select({ enrollmentId: completions.enrollmentId })
      .from(completions)
      .where(and(eq(completions.id, completionId), eq(completions.organizationId, actor.org.id)))
      .limit(1);
    if (!ref) throw completionNotFound();

    const enrollment = await lockEnrollment(tx, actor, ref.enrollmentId); // 1. enrollment
    if (enrollment.status !== "active") throw new RuleViolationError(FROZEN);

    const [current] = await tx // 2. the completion
      .select({ status: completions.status })
      .from(completions)
      .where(and(eq(completions.id, completionId), eq(completions.organizationId, actor.org.id)))
      .for("update")
      .limit(1);
    if (!current) throw completionNotFound();
    if (current.status === "revoked") throw new RuleViolationError(ALREADY_REVOKED);

    // revoked_at / revoked_by_user_id are set by the guard.
    const [row] = await tx
      .update(completions)
      .set({ status: "revoked" })
      .where(and(eq(completions.id, completionId), eq(completions.organizationId, actor.org.id)))
      .returning(columns);
    if (!row) throw completionNotFound();
    await audit(tx, actor, "completion.revoked", row);
    return row;
  });
}
