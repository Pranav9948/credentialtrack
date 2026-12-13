import "server-only";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  auditEvents,
  courses,
  credentialRequirements,
  modules,
  programs,
  type RequirementKind,
} from "@/server/db/schema";
import { NotFoundError, RuleViolationError } from "@/server/errors";
import { conflictFor, dbContext, idParam, type OrgActor } from "./common";

/**
 * Credential requirements (Stage 7.5): what a learner must achieve to earn a program's
 * credential - required courses and required modules (and, since Stage 13, the trainer's
 * assessment).
 * Configuration only; evaluation comes with eligibility (a later stage).
 *
 * Same permissions as programs (view: programs:view, change: programs:manage), enforced again
 * by RLS and app.credential_requirements_guard. Every write locks the program first (lock
 * order program -> course -> module -> requirement). Removing = status 'archived' (history).
 * Archived courses/modules cannot be required; required ones cannot be archived.
 *
 * Stage 13 (drizzle/0045, 0046): a program is "every required course + the trainer's
 * assessment". The trainer's assessment is a pass_assessment requirement WITHOUT an assessment
 * (met when the learner has a PASSED trainer assessment request). New programs get it and new
 * courses get a course requirement automatically (programs.ts, courses.ts). The old "pass
 * assessment X" and "minimum duration" rules are archived history and cannot be added again.
 *
 * Training hours were removed (drizzle/0042, 0043): old hours requirements are archived and can
 * no longer be added (the database refuses active ones: credential_requirements_no_hours).
 */

export interface Requirement {
  id: string;
  kind: RequirementKind;
  course: { id: string; name: string; status: string } | null;
  module: { id: string; name: string; status: string } | null;
  createdAt: Date;
}

export interface RequirementOptions {
  courses: { id: string; name: string }[];
  modules: { id: string; name: string; courseId: string; courseName: string }[];
  /** False when the program already requires the trainer's assessment. */
  canRequireTrainerAssessment: boolean;
}

/** Display order of the kinds (same as app.my_progress_requirements, drizzle/0028). */
export const kindOrder = (kind: unknown) =>
  sql`CASE ${kind}::text WHEN 'min_hours' THEN 0 WHEN 'category_hours' THEN 1
       WHEN 'minimum_programme_duration' THEN 2 WHEN 'course' THEN 3 WHEN 'module' THEN 4
       ELSE 5 END`;

// ------------------------------------------------------------------------- validation

export const courseRequirementSchema = z.object({ courseId: idParam }).strict();
export const moduleRequirementSchema = z.object({ moduleId: idParam }).strict();
const CONFLICTS = {
  credential_requirements_course_key: {
    field: "courseId",
    message: "This course is already required.",
  },
  credential_requirements_module_key: {
    field: "moduleId",
    message: "This module is already required.",
  },
  credential_requirements_trainer_assessment_key: {
    field: "kind",
    message: "The trainer's assessment is already required.",
  },
} as const;

const programNotFound = () => new NotFoundError("Program not found.");
const requirementNotFound = () => new NotFoundError("Requirement not found.");

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

async function lockProgram(tx: Tx, actor: OrgActor, programId: string) {
  const [program] = await tx
    .select({ status: programs.status })
    .from(programs)
    .where(and(eq(programs.id, programId), eq(programs.organizationId, actor.org.id)))
    .for("update")
    .limit(1);
  if (!program) throw programNotFound();
  if (program.status === "archived") {
    throw new RuleViolationError("Archived programs cannot receive new requirements.");
  }
  return program;
}

async function audit(
  tx: Tx,
  actor: OrgActor,
  action: string,
  targetId: string,
  details: Record<string, unknown>,
) {
  await tx.insert(auditEvents).values({
    organizationId: actor.org.id,
    actorUserId: actor.user.id,
    action,
    targetType: "credential_requirement",
    targetId,
    details,
  });
}

// ------------------------------------------------------------------------------ reads

/** The program's ACTIVE requirements: duration first, then courses and modules in order. */
export async function listRequirements(actor: OrgActor, programId: string): Promise<Requirement[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [program] = await tx
      .select({ id: programs.id })
      .from(programs)
      .where(and(eq(programs.id, programId), eq(programs.organizationId, actor.org.id)))
      .limit(1);
    if (!program) throw programNotFound();
    const rows = await tx
      .select({
        id: credentialRequirements.id,
        kind: credentialRequirements.kind,
        createdAt: credentialRequirements.createdAt,
        cId: courses.id,
        cName: courses.name,
        cStatus: courses.status,
        mId: modules.id,
        mName: modules.name,
        mStatus: modules.status,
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
      .where(
        and(
          eq(credentialRequirements.organizationId, actor.org.id),
          eq(credentialRequirements.programId, programId),
          eq(credentialRequirements.status, "active"),
        ),
      )
      .orderBy(
        kindOrder(credentialRequirements.kind),
        asc(courses.position),
        asc(modules.position),
      );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      createdAt: r.createdAt,
      course:
        r.cId && r.cName && r.cStatus ? { id: r.cId, name: r.cName, status: r.cStatus } : null,
      module:
        r.mId && r.mName && r.mStatus ? { id: r.mId, name: r.mName, status: r.mStatus } : null,
    }));
  });
}

/** Active courses and active modules (of active courses) of the program: what can be required. */
export async function listRequirementOptions(
  actor: OrgActor,
  programId: string,
): Promise<RequirementOptions> {
  return withDbContext(dbContext(actor), async (tx) => {
    const courseRows = await tx
      .select({ id: courses.id, name: courses.name })
      .from(courses)
      .where(
        and(
          eq(courses.organizationId, actor.org.id),
          eq(courses.programId, programId),
          eq(courses.status, "active"),
        ),
      )
      .orderBy(asc(courses.position));
    const moduleRows = await tx
      .select({
        id: modules.id,
        name: modules.name,
        courseId: courses.id,
        courseName: courses.name,
      })
      .from(modules)
      .innerJoin(
        courses,
        and(eq(courses.organizationId, modules.organizationId), eq(courses.id, modules.courseId)),
      )
      .where(
        and(
          eq(modules.organizationId, actor.org.id),
          eq(courses.programId, programId),
          eq(courses.status, "active"),
          eq(modules.status, "active"),
        ),
      )
      .orderBy(asc(courses.position), asc(modules.position));
    const trainer = await tx
      .select({ id: credentialRequirements.id })
      .from(credentialRequirements)
      .where(
        and(
          eq(credentialRequirements.organizationId, actor.org.id),
          eq(credentialRequirements.programId, programId),
          sql`${credentialRequirements.kind}::text = 'pass_assessment'`,
          isNull(credentialRequirements.assessmentId),
          eq(credentialRequirements.status, "active"),
        ),
      )
      .limit(1);
    return {
      courses: courseRows,
      modules: moduleRows,
      canRequireTrainerAssessment: trainer.length === 0,
    };
  });
}

// ----------------------------------------------------------------------------- writes

export async function addCourseRequirement(
  actor: OrgActor,
  programId: string,
  courseId: string,
): Promise<{ id: string }> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      await lockProgram(tx, actor, programId);
      const [course] = await tx
        .select({ status: courses.status })
        .from(courses)
        .where(
          and(
            eq(courses.id, courseId),
            eq(courses.organizationId, actor.org.id),
            eq(courses.programId, programId),
          ),
        )
        .limit(1);
      // Not in this program (or another organization's): 404.
      if (!course) throw new NotFoundError("Course not found in this program.");
      if (course.status === "archived") {
        throw new RuleViolationError("Archived courses cannot be required.");
      }
      const [row] = await tx
        .insert(credentialRequirements)
        .values({
          organizationId: actor.org.id,
          programId,
          kind: "course",
          courseId,
          createdByUserId: actor.user.id,
        })
        .returning({ id: credentialRequirements.id });
      await audit(tx, actor, "requirement.created", row.id, {
        programId,
        kind: "course",
        courseId,
      });
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

export async function addModuleRequirement(
  actor: OrgActor,
  programId: string,
  moduleId: string,
): Promise<{ id: string }> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      await lockProgram(tx, actor, programId);
      const [mod] = await tx
        .select({
          courseId: modules.courseId,
          status: modules.status,
          courseStatus: courses.status,
        })
        .from(modules)
        .innerJoin(
          courses,
          and(eq(courses.organizationId, modules.organizationId), eq(courses.id, modules.courseId)),
        )
        .where(
          and(
            eq(modules.id, moduleId),
            eq(modules.organizationId, actor.org.id),
            eq(courses.programId, programId),
          ),
        )
        .limit(1);
      if (!mod) throw new NotFoundError("Module not found in this program.");
      if (mod.courseStatus === "archived") {
        throw new RuleViolationError("Archived courses cannot be required.");
      }
      if (mod.status === "archived") {
        throw new RuleViolationError("Archived modules cannot be required.");
      }
      const [row] = await tx
        .insert(credentialRequirements)
        .values({
          organizationId: actor.org.id,
          programId,
          kind: "module",
          courseId: mod.courseId,
          moduleId,
          createdByUserId: actor.user.id,
        })
        .returning({ id: credentialRequirements.id });
      await audit(tx, actor, "requirement.created", row.id, {
        programId,
        kind: "module",
        courseId: mod.courseId,
        moduleId,
      });
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/**
 * Stage 13: require the trainer's assessment (a pass_assessment requirement without an
 * assessment). Also used by createProgram inside its own transaction.
 */
export async function insertTrainerAssessmentRequirement(
  tx: Tx,
  actor: OrgActor,
  programId: string,
): Promise<{ id: string }> {
  const [row] = await tx
    .insert(credentialRequirements)
    .values({
      organizationId: actor.org.id,
      programId,
      kind: "pass_assessment",
      createdByUserId: actor.user.id,
    })
    .returning({ id: credentialRequirements.id });
  await audit(tx, actor, "requirement.created", row.id, {
    programId,
    kind: "pass_assessment",
    trainerAssessment: true,
  });
  return row;
}

/** Stage 13: adds the trainer's assessment requirement when the program has none (unarchive). */
export async function ensureTrainerAssessmentRequirement(
  tx: Tx,
  actor: OrgActor,
  programId: string,
): Promise<void> {
  const existing = await tx
    .select({ id: credentialRequirements.id })
    .from(credentialRequirements)
    .where(
      and(
        eq(credentialRequirements.organizationId, actor.org.id),
        eq(credentialRequirements.programId, programId),
        sql`${credentialRequirements.kind}::text = 'pass_assessment'`,
        isNull(credentialRequirements.assessmentId),
        eq(credentialRequirements.status, "active"),
      ),
    )
    .limit(1);
  if (existing.length === 0) await insertTrainerAssessmentRequirement(tx, actor, programId);
}

/** Stage 13: require the trainer's assessment again after it was removed. */
export async function addTrainerAssessmentRequirement(
  actor: OrgActor,
  programId: string,
): Promise<{ id: string }> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      await lockProgram(tx, actor, programId);
      return insertTrainerAssessmentRequirement(tx, actor, programId);
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/**
 * Stage 13: a new course is required automatically (inside the caller's transaction, after the
 * program is locked).
 */
export async function insertCourseRequirement(
  tx: Tx,
  actor: OrgActor,
  programId: string,
  courseId: string,
): Promise<void> {
  const [row] = await tx
    .insert(credentialRequirements)
    .values({
      organizationId: actor.org.id,
      programId,
      kind: "course",
      courseId,
      createdByUserId: actor.user.id,
    })
    .returning({ id: credentialRequirements.id });
  await audit(tx, actor, "requirement.created", row.id, {
    programId,
    kind: "course",
    courseId,
    automatic: true,
  });
}

/**
 * Stage 13: archiving a course first removes (archives) its active course and module
 * requirements, inside the caller's transaction. Returns how many were removed.
 */
export async function archiveCourseRequirements(
  tx: Tx,
  actor: OrgActor,
  programId: string,
  courseId: string,
): Promise<number> {
  const rows = await tx
    .update(credentialRequirements)
    .set({ status: "archived" })
    .where(
      and(
        eq(credentialRequirements.organizationId, actor.org.id),
        eq(credentialRequirements.programId, programId),
        eq(credentialRequirements.courseId, courseId),
        eq(credentialRequirements.status, "active"),
      ),
    )
    .returning({ id: credentialRequirements.id, kind: credentialRequirements.kind });
  for (const r of rows) {
    await audit(tx, actor, "requirement.removed", r.id, {
      programId,
      kind: r.kind,
      reason: "course-archived",
    });
  }
  return rows.length;
}

/** Removes (archives) a requirement. Removed requirements stay as history. */
export async function removeRequirement(actor: OrgActor, id: string): Promise<void> {
  await withDbContext(dbContext(actor), async (tx) => {
    const [ref] = await tx
      .select({ programId: credentialRequirements.programId })
      .from(credentialRequirements)
      .where(
        and(
          eq(credentialRequirements.id, id),
          eq(credentialRequirements.organizationId, actor.org.id),
        ),
      )
      .limit(1);
    if (!ref) throw requirementNotFound();
    // Lock order: program first (removing is allowed even when the program is archived).
    const [program] = await tx
      .select({ id: programs.id })
      .from(programs)
      .where(and(eq(programs.id, ref.programId), eq(programs.organizationId, actor.org.id)))
      .for("update")
      .limit(1);
    if (!program) throw programNotFound();
    const [current] = await tx
      .select({ status: credentialRequirements.status, kind: credentialRequirements.kind })
      .from(credentialRequirements)
      .where(
        and(
          eq(credentialRequirements.id, id),
          eq(credentialRequirements.organizationId, actor.org.id),
        ),
      )
      .for("update")
      .limit(1);
    if (!current) throw requirementNotFound();
    if (current.status === "archived") {
      throw new RuleViolationError("Removed requirements cannot be changed.");
    }
    await tx
      .update(credentialRequirements)
      .set({ status: "archived" })
      .where(
        and(
          eq(credentialRequirements.id, id),
          eq(credentialRequirements.organizationId, actor.org.id),
        ),
      );
    await audit(tx, actor, "requirement.removed", id, {
      programId: ref.programId,
      kind: current.kind,
    });
  });
}
