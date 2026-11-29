import "server-only";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  ENROLLMENT_STATUSES,
  auditEvents,
  cohorts,
  enrollments,
  memberships,
  programs,
  users,
  type CohortStatus,
  type EnrollmentStatus,
  type WithdrawalReason,
} from "@/server/db/schema";
import { NotFoundError, RuleViolationError } from "@/server/errors";
import { conflictFor, dbContext, idParam, optionalText, type OrgActor } from "./common";

/**
 * Enrollments (Stage 6.6): a learner's place in a cohort.
 *
 * - Staff (learners:enroll) enrol, withdraw and complete; staff (enrollments:view) view.
 * - Learners (records:view-own) see their OWN enrollments - every status, as history.
 * - Rows are never deleted. completed and withdrawn are final (frozen).
 * - The database enforces all of it again (drizzle/0008_enrollments.sql): this service checks
 *   first only to give clear messages; app.enrollments_guard() is the race-safe guarantee.
 * - Member removal and cohort cancellation withdraw active enrollments automatically (database
 *   triggers), with the reason recorded and audited.
 */

export interface Enrollment {
  id: string;
  cohortId: string;
  userId: string;
  /** null when the learner is no longer a member (their details are not visible). */
  learner: { id: string; name: string; email: string | null } | null;
  status: EnrollmentStatus;
  enrolledAt: Date;
  completedAt: Date | null;
  withdrawnAt: Date | null;
  withdrawalReason: WithdrawalReason | null;
  withdrawalNote: string | null;
  updatedAt: Date;
}

/** A learner's own enrollment. Cohort/program details only while access is allowed. */
export interface MyEnrollment {
  id: string;
  cohortId: string;
  status: EnrollmentStatus;
  enrolledAt: Date;
  completedAt: Date | null;
  withdrawnAt: Date | null;
  withdrawalReason: WithdrawalReason | null;
  cohort: {
    id: string;
    name: string;
    startDate: string;
    endDate: string;
    status: CohortStatus;
  } | null;
  program: { id: string; name: string } | null;
}

// ------------------------------------------------------------------------- validation

export const enrollSchema = z.object({ userId: idParam }).strict();
export const withdrawSchema = z
  .object({ note: optionalText(500, "Note", true).optional() })
  .strict();
export const enrollmentListQuerySchema = z
  .object({
    status: z
      .enum(ENROLLMENT_STATUSES, { message: "Status must be active, completed or withdrawn." })
      .optional(),
  })
  .strict();

export type EnrollInput = z.infer<typeof enrollSchema>;
export type WithdrawInput = z.infer<typeof withdrawSchema>;

const CONFLICTS = {
  enrollments_open_learner_key: {
    field: "userId",
    message: "This learner is already enrolled in this cohort.",
  },
} as const;

const enrollmentNotFound = () => new NotFoundError("Enrollment not found.");
const cohortNotFound = () => new NotFoundError("Cohort not found.");
const memberNotFound = () => new NotFoundError("Member not found.");
const FROZEN = "Completed or withdrawn enrollments cannot be changed.";

// ------------------------------------------------------------------------------ reads

const staffColumns = {
  id: enrollments.id,
  cohortId: enrollments.cohortId,
  userId: enrollments.userId,
  status: enrollments.status,
  enrolledAt: enrollments.createdAt,
  completedAt: enrollments.completedAt,
  withdrawnAt: enrollments.withdrawnAt,
  withdrawalReason: enrollments.withdrawalReason,
  withdrawalNote: enrollments.withdrawalNote,
  updatedAt: enrollments.updatedAt,
  learnerId: users.id,
  learnerName: users.name,
  learnerEmail: users.email,
};

type StaffRow = {
  [K in keyof typeof staffColumns]: unknown;
} & {
  learnerId: string | null;
  learnerName: string | null;
  learnerEmail: string | null;
};

function toEnrollment(row: StaffRow): Enrollment {
  const { learnerId, learnerName, learnerEmail, ...rest } = row;
  return {
    ...(rest as Omit<Enrollment, "learner">),
    // Removed learners are not visible to staff any more (RLS on users): learner = null.
    learner: learnerId ? { id: learnerId, name: learnerName ?? "", email: learnerEmail } : null,
  };
}

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

/** Staff view of enrollments, with the learner's name when they are still a member. */
function selectStaff(tx: Tx) {
  return tx
    .select(staffColumns)
    .from(enrollments)
    .leftJoin(users, eq(users.id, enrollments.userId));
}

export async function listCohortEnrollments(
  actor: OrgActor,
  cohortId: string,
  status?: EnrollmentStatus,
): Promise<Enrollment[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [cohort] = await tx
      .select({ id: cohorts.id })
      .from(cohorts)
      .where(and(eq(cohorts.id, cohortId), eq(cohorts.organizationId, actor.org.id)))
      .limit(1);
    if (!cohort) throw cohortNotFound();
    const rows = await selectStaff(tx)
      .where(
        and(
          eq(enrollments.organizationId, actor.org.id),
          eq(enrollments.cohortId, cohortId),
          status ? eq(enrollments.status, status) : undefined,
        ),
      )
      .orderBy(asc(enrollments.createdAt), asc(enrollments.id));
    return rows.map(toEnrollment);
  });
}

export async function getEnrollment(actor: OrgActor, id: string): Promise<Enrollment> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [row] = await selectStaff(tx)
      .where(and(eq(enrollments.id, id), eq(enrollments.organizationId, actor.org.id)))
      .limit(1);
    if (!row) throw enrollmentNotFound();
    return toEnrollment(row);
  });
}

/** The calling learner's own enrollments, newest first. */
export async function listMyEnrollments(actor: OrgActor): Promise<MyEnrollment[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    // Cohort and program rows are only visible to a learner through an active or completed
    // enrollment of their current membership (RLS); otherwise the joins give null.
    const rows = await tx
      .select({
        id: enrollments.id,
        cohortId: enrollments.cohortId,
        status: enrollments.status,
        enrolledAt: enrollments.createdAt,
        completedAt: enrollments.completedAt,
        withdrawnAt: enrollments.withdrawnAt,
        withdrawalReason: enrollments.withdrawalReason,
        cId: cohorts.id,
        cName: cohorts.name,
        cStart: cohorts.startDate,
        cEnd: cohorts.endDate,
        cStatus: cohorts.status,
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
    return rows.map((r) => ({
      id: r.id,
      cohortId: r.cohortId,
      status: r.status,
      enrolledAt: r.enrolledAt,
      completedAt: r.completedAt,
      withdrawnAt: r.withdrawnAt,
      withdrawalReason: r.withdrawalReason,
      cohort:
        r.cId && r.cName && r.cStart && r.cEnd && r.cStatus
          ? { id: r.cId, name: r.cName, startDate: r.cStart, endDate: r.cEnd, status: r.cStatus }
          : null,
      program: r.pId && r.pName ? { id: r.pId, name: r.pName } : null,
    }));
  });
}

// ----------------------------------------------------------------------------- writes

export async function enrollLearner(
  actor: OrgActor,
  cohortId: string,
  input: EnrollInput,
): Promise<Enrollment> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [cohort] = await tx
        .select({ status: cohorts.status, programStatus: programs.status })
        .from(cohorts)
        .innerJoin(
          programs,
          and(
            eq(programs.organizationId, cohorts.organizationId),
            eq(programs.id, cohorts.programId),
          ),
        )
        .where(and(eq(cohorts.id, cohortId), eq(cohorts.organizationId, actor.org.id)))
        .limit(1);
      if (!cohort) throw cohortNotFound();

      // Not a member (or another organization's user): 404, like an unknown user.
      const [member] = await tx
        .select({ role: memberships.role, status: memberships.status })
        .from(memberships)
        .where(
          and(eq(memberships.organizationId, actor.org.id), eq(memberships.userId, input.userId)),
        )
        .limit(1);
      if (!member || member.status !== "active") throw memberNotFound();
      if (member.role !== "learner") {
        throw new RuleViolationError("Only learners can be enrolled.", {
          fieldErrors: { userId: "Only learners can be enrolled." },
        });
      }
      if (cohort.status !== "planned" && cohort.status !== "active") {
        throw new RuleViolationError("This cohort is not open for new enrollments.");
      }
      if (cohort.programStatus === "archived") {
        throw new RuleViolationError("Archived programs cannot receive new enrollments.");
      }

      const [created] = await tx
        .insert(enrollments)
        .values({
          organizationId: actor.org.id,
          cohortId,
          userId: input.userId,
          enrolledByUserId: actor.user.id,
        })
        .returning({ id: enrollments.id });
      await tx.insert(auditEvents).values({
        organizationId: actor.org.id,
        actorUserId: actor.user.id,
        action: "enrollment.created",
        targetType: "enrollment",
        targetId: created.id,
        details: { cohortId, userId: input.userId },
      });
      const [row] = await selectStaff(tx)
        .where(and(eq(enrollments.id, created.id), eq(enrollments.organizationId, actor.org.id)))
        .limit(1);
      if (!row) throw enrollmentNotFound();
      return toEnrollment(row);
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/** Shared by withdraw and complete: lock the row, check it is still active, change it. */
async function finishEnrollment(
  actor: OrgActor,
  id: string,
  change: { status: "withdrawn"; withdrawalNote: string | null } | { status: "completed" },
): Promise<Enrollment> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [current] = await tx
      .select({
        status: enrollments.status,
        cohortId: enrollments.cohortId,
        userId: enrollments.userId,
      })
      .from(enrollments)
      .where(and(eq(enrollments.id, id), eq(enrollments.organizationId, actor.org.id)))
      .for("update")
      .limit(1);
    if (!current) throw enrollmentNotFound();
    if (current.status !== "active") throw new RuleViolationError(FROZEN);

    // completed_* / withdrawn_* / withdrawal_reason are set by the database guard.
    const updated = await tx
      .update(enrollments)
      .set(change)
      .where(and(eq(enrollments.id, id), eq(enrollments.organizationId, actor.org.id)))
      .returning({ id: enrollments.id });
    if (updated.length !== 1) throw enrollmentNotFound();

    await tx.insert(auditEvents).values({
      organizationId: actor.org.id,
      actorUserId: actor.user.id,
      action: change.status === "withdrawn" ? "enrollment.withdrawn" : "enrollment.completed",
      targetType: "enrollment",
      targetId: id,
      // Never the note: it may contain personal details.
      details:
        change.status === "withdrawn"
          ? { cohortId: current.cohortId, userId: current.userId, reason: "staff" }
          : { cohortId: current.cohortId, userId: current.userId },
    });
    const [row] = await selectStaff(tx)
      .where(and(eq(enrollments.id, id), eq(enrollments.organizationId, actor.org.id)))
      .limit(1);
    if (!row) throw enrollmentNotFound();
    return toEnrollment(row);
  });
}

export async function withdrawEnrollment(
  actor: OrgActor,
  id: string,
  input: WithdrawInput,
): Promise<Enrollment> {
  return finishEnrollment(actor, id, { status: "withdrawn", withdrawalNote: input.note ?? null });
}

export async function completeEnrollment(actor: OrgActor, id: string): Promise<Enrollment> {
  return finishEnrollment(actor, id, { status: "completed" });
}
