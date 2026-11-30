import "server-only";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  TRAINER_ROLES,
  auditEvents,
  cohortTrainers,
  cohorts,
  memberships,
  programs,
  users,
  type CohortStatus,
} from "@/server/db/schema";
import { NotFoundError, RuleViolationError } from "@/server/errors";
import { conflictFor, dbContext, idParam, type OrgActor } from "./common";

/**
 * Trainer assignments (Stage 7.6): staff assigned to run a cohort. Trainer duties reuse the
 * assessor role (TRAINER_ROLES). Assign/remove: cohorts:manage; view: cohorts:view. RLS,
 * app.cohort_trainers_guard and the role-change trigger enforce it again (drizzle/0013).
 * Removed = status 'archived' (history). A member who stops being an active assessor loses
 * their assignments automatically; removing the member deletes them.
 */

export interface CohortTrainer {
  id: string;
  userId: string;
  name: string;
  email: string | null;
  assignedAt: Date;
}

export interface MyTrainerCohort {
  assignmentId: string;
  cohort: { id: string; name: string; startDate: string; endDate: string; status: CohortStatus };
  program: { id: string; name: string };
}

export const assignTrainerSchema = z.object({ userId: idParam }).strict();

const CONFLICTS = {
  cohort_trainers_active_key: {
    field: "userId",
    message: "This person is already a trainer of this cohort.",
  },
} as const;

const isTrainerRole = (role: string) => (TRAINER_ROLES as readonly string[]).includes(role);

async function audit(
  tx: Parameters<Parameters<typeof withDbContext>[1]>[0],
  actor: OrgActor,
  action: string,
  targetId: string,
  details: Record<string, unknown>,
) {
  await tx.insert(auditEvents).values({
    organizationId: actor.org.id,
    actorUserId: actor.user.id,
    action,
    targetType: "cohort_trainer",
    targetId,
    details,
  });
}

/** Active trainers of a cohort (cohort must be in this organization). */
export async function listCohortTrainers(
  actor: OrgActor,
  cohortId: string,
): Promise<CohortTrainer[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [cohort] = await tx
      .select({ id: cohorts.id })
      .from(cohorts)
      .where(and(eq(cohorts.id, cohortId), eq(cohorts.organizationId, actor.org.id)))
      .limit(1);
    if (!cohort) throw new NotFoundError("Cohort not found.");
    const rows = await tx
      .select({
        id: cohortTrainers.id,
        userId: cohortTrainers.userId,
        name: users.name,
        email: users.email,
        assignedAt: cohortTrainers.createdAt,
      })
      .from(cohortTrainers)
      .innerJoin(users, eq(users.id, cohortTrainers.userId))
      .where(
        and(
          eq(cohortTrainers.organizationId, actor.org.id),
          eq(cohortTrainers.cohortId, cohortId),
          eq(cohortTrainers.status, "active"),
        ),
      )
      .orderBy(asc(users.name));
    return rows;
  });
}

/** Active assessors (trainer roles) of the organization who are not yet trainers of the cohort. */
export async function listTrainerCandidates(
  actor: OrgActor,
  cohortId: string,
): Promise<{ userId: string; name: string; email: string | null }[]> {
  const [current, members] = await Promise.all([
    listCohortTrainers(actor, cohortId),
    withDbContext(dbContext(actor), (tx) =>
      tx
        .select({
          userId: memberships.userId,
          role: memberships.role,
          status: memberships.status,
          name: users.name,
          email: users.email,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(memberships.organizationId, actor.org.id))
        .orderBy(asc(users.name)),
    ),
  ]);
  const assigned = new Set(current.map((t) => t.userId));
  return members
    .filter((m) => m.status === "active" && isTrainerRole(m.role) && !assigned.has(m.userId))
    .map(({ userId, name, email }) => ({ userId, name, email }));
}

export async function assignTrainer(
  actor: OrgActor,
  cohortId: string,
  userId: string,
): Promise<{ id: string }> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [cohort] = await tx
        .select({ status: cohorts.status })
        .from(cohorts)
        .where(and(eq(cohorts.id, cohortId), eq(cohorts.organizationId, actor.org.id)))
        .limit(1);
      if (!cohort) throw new NotFoundError("Cohort not found.");
      if (cohort.status === "completed" || cohort.status === "cancelled") {
        throw new RuleViolationError("Trainers can only be assigned to planned or active cohorts.");
      }
      const [member] = await tx
        .select({ role: memberships.role, status: memberships.status })
        .from(memberships)
        .where(and(eq(memberships.organizationId, actor.org.id), eq(memberships.userId, userId)))
        .limit(1);
      // Not a member here (or another organization's user): 404, like an unknown user.
      if (!member) throw new NotFoundError("Member not found.");
      if (member.status !== "active" || !isTrainerRole(member.role)) {
        throw new RuleViolationError("Only active assessors can be assigned as trainers.", {
          fieldErrors: { userId: "Only active assessors can be assigned as trainers." },
        });
      }
      const [row] = await tx
        .insert(cohortTrainers)
        .values({ organizationId: actor.org.id, cohortId, userId, assignedByUserId: actor.user.id })
        .returning({ id: cohortTrainers.id });
      await audit(tx, actor, "trainer.assigned", row.id, { cohortId, userId });
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

export async function removeTrainer(actor: OrgActor, assignmentId: string): Promise<void> {
  await withDbContext(dbContext(actor), async (tx) => {
    const [current] = await tx
      .select({
        status: cohortTrainers.status,
        cohortId: cohortTrainers.cohortId,
        userId: cohortTrainers.userId,
      })
      .from(cohortTrainers)
      .where(
        and(eq(cohortTrainers.id, assignmentId), eq(cohortTrainers.organizationId, actor.org.id)),
      )
      .for("update")
      .limit(1);
    if (!current) throw new NotFoundError("Trainer assignment not found.");
    if (current.status === "archived") {
      throw new RuleViolationError("Removed trainer assignments cannot be changed.");
    }
    await tx
      .update(cohortTrainers)
      .set({ status: "archived" })
      .where(
        and(eq(cohortTrainers.id, assignmentId), eq(cohortTrainers.organizationId, actor.org.id)),
      );
    await audit(tx, actor, "trainer.removed", assignmentId, {
      cohortId: current.cohortId,
      userId: current.userId,
      reason: "staff",
    });
  });
}

/** The caller's own active assignments (e.g. an assessor's "My cohorts"). */
export async function listMyTrainerCohorts(actor: OrgActor): Promise<MyTrainerCohort[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const rows = await tx
      .select({
        assignmentId: cohortTrainers.id,
        cId: cohorts.id,
        cName: cohorts.name,
        cStart: cohorts.startDate,
        cEnd: cohorts.endDate,
        cStatus: cohorts.status,
        pId: programs.id,
        pName: programs.name,
      })
      .from(cohortTrainers)
      .innerJoin(
        cohorts,
        and(
          eq(cohorts.organizationId, cohortTrainers.organizationId),
          eq(cohorts.id, cohortTrainers.cohortId),
        ),
      )
      .innerJoin(
        programs,
        and(
          eq(programs.organizationId, cohorts.organizationId),
          eq(programs.id, cohorts.programId),
        ),
      )
      .where(
        and(
          eq(cohortTrainers.organizationId, actor.org.id),
          eq(cohortTrainers.userId, actor.user.id),
          eq(cohortTrainers.status, "active"),
        ),
      )
      .orderBy(asc(cohorts.startDate), asc(cohorts.name));
    return rows.map((r) => ({
      assignmentId: r.assignmentId,
      cohort: { id: r.cId, name: r.cName, startDate: r.cStart, endDate: r.cEnd, status: r.cStatus },
      program: { id: r.pId, name: r.pName },
    }));
  });
}
