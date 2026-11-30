import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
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
 * credential - a minimum of approved training hours, required courses, required modules.
 * Configuration only; evaluation comes with eligibility (a later stage).
 *
 * Same permissions as programs (view: programs:view, change: programs:manage), enforced again
 * by RLS and app.credential_requirements_guard. Every write locks the program first (lock
 * order program -> course -> module -> requirement). Removing = status 'archived' (history).
 * Archived courses/modules cannot be required; required ones cannot be archived.
 */

export interface Requirement {
  id: string;
  kind: RequirementKind;
  minMinutes: number | null;
  course: { id: string; name: string; status: string } | null;
  module: { id: string; name: string; status: string } | null;
  createdAt: Date;
}

export interface RequirementOptions {
  courses: { id: string; name: string }[];
  modules: { id: string; name: string; courseId: string; courseName: string }[];
}

// ------------------------------------------------------------------------- validation

export const minHoursSchema = z
  .object({
    hours: z
      .number({ message: "Hours must be a number." })
      .positive({ message: "Hours must be more than 0." })
      .max(10000, { message: "Hours must be at most 10000." })
      .refine((h) => Number.isInteger(h * 4), { message: "Use quarter hours (e.g. 1.25)." }),
  })
  .strict();
export const courseRequirementSchema = z.object({ courseId: idParam }).strict();
export const moduleRequirementSchema = z.object({ moduleId: idParam }).strict();

const CONFLICTS = {
  credential_requirements_min_hours_key: {
    field: "hours",
    message: "This program already has a minimum-hours requirement.",
  },
  credential_requirements_course_key: {
    field: "courseId",
    message: "This course is already required.",
  },
  credential_requirements_module_key: {
    field: "moduleId",
    message: "This module is already required.",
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

/** The program's ACTIVE requirements: minimum hours first, then courses and modules in order. */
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
        minMinutes: credentialRequirements.minMinutes,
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
        sql`CASE ${credentialRequirements.kind} WHEN 'min_hours' THEN 0 WHEN 'course' THEN 1 ELSE 2 END`,
        asc(courses.position),
        asc(modules.position),
      );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      minMinutes: r.minMinutes,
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
    return { courses: courseRows, modules: moduleRows };
  });
}

// ----------------------------------------------------------------------------- writes

/** Sets (adds or changes) the program's minimum of approved training hours. */
export async function setMinimumHours(
  actor: OrgActor,
  programId: string,
  hours: number,
): Promise<{ id: string; minMinutes: number }> {
  const minMinutes = Math.round(hours * 60);
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      await lockProgram(tx, actor, programId);
      const [current] = await tx
        .select({ id: credentialRequirements.id, minMinutes: credentialRequirements.minMinutes })
        .from(credentialRequirements)
        .where(
          and(
            eq(credentialRequirements.organizationId, actor.org.id),
            eq(credentialRequirements.programId, programId),
            eq(credentialRequirements.kind, "min_hours"),
            eq(credentialRequirements.status, "active"),
          ),
        )
        .for("update")
        .limit(1);
      if (current) {
        if (current.minMinutes === minMinutes) return { id: current.id, minMinutes };
        await tx
          .update(credentialRequirements)
          .set({ minMinutes })
          .where(
            and(
              eq(credentialRequirements.id, current.id),
              eq(credentialRequirements.organizationId, actor.org.id),
            ),
          );
        await audit(tx, actor, "requirement.updated", current.id, {
          programId,
          kind: "min_hours",
          from: current.minMinutes,
          to: minMinutes,
        });
        return { id: current.id, minMinutes };
      }
      const [row] = await tx
        .insert(credentialRequirements)
        .values({
          organizationId: actor.org.id,
          programId,
          kind: "min_hours",
          minMinutes,
          createdByUserId: actor.user.id,
        })
        .returning({ id: credentialRequirements.id });
      await audit(tx, actor, "requirement.created", row.id, {
        programId,
        kind: "min_hours",
        minMinutes,
      });
      return { id: row.id, minMinutes };
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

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
