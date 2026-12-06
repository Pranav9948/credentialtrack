import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  HOUR_CATEGORIES,
  MAX_REQUIREMENT_DAYS,
  assessments,
  auditEvents,
  courses,
  credentialRequirements,
  modules,
  programs,
  type HourCategory,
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
 *
 * Stage 11.4 (drizzle/0028): "pass assessment X" (an ACTIVE assessment of the same program; the
 * composite foreign key and the guard refuse anything else, and a required assessment cannot be
 * archived), "minimum programme duration" (whole days since the enrollment date) and "approved
 * hours in one category" (category_hours: min_minutes of APPROVED time in that hour category -
 * one per category; the same upsert as the minimum hours).
 */

export interface Requirement {
  id: string;
  kind: RequirementKind;
  minMinutes: number | null;
  course: { id: string; name: string; status: string } | null;
  module: { id: string; name: string; status: string } | null;
  /** pass_assessment only. */
  assessment: { id: string; title: string; status: string } | null;
  /** minimum_programme_duration only: whole days. */
  minDays: number | null;
  /** category_hours only (minMinutes is the minimum). */
  hourCategory: HourCategory | null;
  createdAt: Date;
}

export interface RequirementOptions {
  courses: { id: string; name: string }[];
  modules: { id: string; name: string; courseId: string; courseName: string }[];
  /** Active assessments of the program that no active requirement uses yet. */
  assessments: { id: string; title: string }[];
}

/** Display order of the kinds (same as app.my_progress_requirements, drizzle/0028). */
export const kindOrder = (kind: unknown) =>
  sql`CASE ${kind}::text WHEN 'min_hours' THEN 0 WHEN 'category_hours' THEN 1
       WHEN 'minimum_programme_duration' THEN 2 WHEN 'course' THEN 3 WHEN 'module' THEN 4
       ELSE 5 END`;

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
/** Stage 11.4: approved hours in one category - same hour rules as the minimum hours. */
export const categoryHoursSchema = z
  .object({
    category: z.enum(HOUR_CATEGORIES, { message: "Choose an hour category." }),
    hours: minHoursSchema.shape.hours,
  })
  .strict();
export const courseRequirementSchema = z.object({ courseId: idParam }).strict();
export const moduleRequirementSchema = z.object({ moduleId: idParam }).strict();
export const assessmentRequirementSchema = z.object({ assessmentId: idParam }).strict();
export const minDurationSchema = z
  .object({
    days: z
      .number({ message: "Days must be a whole number." })
      .int({ message: "Days must be a whole number." })
      .min(1, { message: "Days must be at least 1." })
      .max(MAX_REQUIREMENT_DAYS, { message: `Days must be at most ${MAX_REQUIREMENT_DAYS}.` }),
  })
  .strict();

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
  credential_requirements_assessment_key: {
    field: "assessmentId",
    message: "This assessment is already required.",
  },
  credential_requirements_category_key: {
    field: "category",
    message: "This program already has a requirement for this hour category.",
  },
  credential_requirements_min_days_key: {
    field: "days",
    message: "This program already has a minimum-duration requirement.",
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
        aId: assessments.id,
        aTitle: assessments.title,
        aStatus: assessments.status,
        minDays: credentialRequirements.minDays,
        hourCategory: credentialRequirements.hourCategory,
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
      .leftJoin(
        assessments,
        and(
          eq(assessments.organizationId, credentialRequirements.organizationId),
          eq(assessments.programId, credentialRequirements.programId),
          eq(assessments.id, credentialRequirements.assessmentId),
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
        asc(credentialRequirements.hourCategory),
        asc(courses.position),
        asc(modules.position),
        asc(assessments.title),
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
      assessment:
        r.aId && r.aTitle && r.aStatus ? { id: r.aId, title: r.aTitle, status: r.aStatus } : null,
      minDays: r.minDays,
      hourCategory: r.hourCategory,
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
    // Stage 11.4: active assessments of the program not already required.
    const assessmentRows = await tx
      .select({ id: assessments.id, title: assessments.title })
      .from(assessments)
      .where(
        and(
          eq(assessments.organizationId, actor.org.id),
          eq(assessments.programId, programId),
          eq(assessments.status, "active"),
          sql`NOT EXISTS (SELECT 1 FROM ${credentialRequirements} r
                 WHERE r.organization_id = "assessments"."organization_id"
                   AND r.assessment_id = "assessments"."id" AND r.status = 'active')`,
        ),
      )
      .orderBy(asc(assessments.title), asc(assessments.id));
    return { courses: courseRows, modules: moduleRows, assessments: assessmentRows };
  });
}

// ----------------------------------------------------------------------------- writes

/** Sets (adds or changes) the program's minimum of approved training hours. */
export function setMinimumHours(
  actor: OrgActor,
  programId: string,
  hours: number,
): Promise<{ id: string; minMinutes: number }> {
  return upsertHours(actor, programId, hours, null);
}

/** Stage 11.4: sets (or changes) the approved hours required in ONE hour category. */
export function setCategoryHours(
  actor: OrgActor,
  programId: string,
  category: HourCategory,
  hours: number,
): Promise<{ id: string; minMinutes: number }> {
  return upsertHours(actor, programId, hours, category);
}

/** min_hours (category null) or category_hours: one active requirement each, upserted. */
async function upsertHours(
  actor: OrgActor,
  programId: string,
  hours: number,
  category: HourCategory | null,
): Promise<{ id: string; minMinutes: number }> {
  const minMinutes = Math.round(hours * 60);
  const kind = category ? "category_hours" : "min_hours";
  const scope = category ? { hourCategory: category } : {};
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
            eq(credentialRequirements.kind, kind),
            category ? eq(credentialRequirements.hourCategory, category) : undefined,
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
          kind,
          ...scope,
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
          kind,
          ...scope,
          minMinutes,
          createdByUserId: actor.user.id,
        })
        .returning({ id: credentialRequirements.id });
      await audit(tx, actor, "requirement.created", row.id, {
        programId,
        kind,
        ...scope,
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

/**
 * Stage 11.4: sets (adds or changes) the program's minimum programme duration in whole days,
 * counted from each learner's enrollment date. Same pattern as setMinimumHours.
 */
export async function setMinimumDuration(
  actor: OrgActor,
  programId: string,
  days: number,
): Promise<{ id: string; minDays: number }> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      await lockProgram(tx, actor, programId);
      const [current] = await tx
        .select({ id: credentialRequirements.id, minDays: credentialRequirements.minDays })
        .from(credentialRequirements)
        .where(
          and(
            eq(credentialRequirements.organizationId, actor.org.id),
            eq(credentialRequirements.programId, programId),
            sql`${credentialRequirements.kind}::text = 'minimum_programme_duration'`,
            eq(credentialRequirements.status, "active"),
          ),
        )
        .for("update")
        .limit(1);
      if (current) {
        if (current.minDays === days) return { id: current.id, minDays: days };
        await tx
          .update(credentialRequirements)
          .set({ minDays: days })
          .where(
            and(
              eq(credentialRequirements.id, current.id),
              eq(credentialRequirements.organizationId, actor.org.id),
            ),
          );
        await audit(tx, actor, "requirement.updated", current.id, {
          programId,
          kind: "minimum_programme_duration",
          from: current.minDays,
          to: days,
        });
        return { id: current.id, minDays: days };
      }
      const [row] = await tx
        .insert(credentialRequirements)
        .values({
          organizationId: actor.org.id,
          programId,
          kind: "minimum_programme_duration",
          minDays: days,
          createdByUserId: actor.user.id,
        })
        .returning({ id: credentialRequirements.id });
      await audit(tx, actor, "requirement.created", row.id, {
        programId,
        kind: "minimum_programme_duration",
        minDays: days,
      });
      return { id: row.id, minDays: days };
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/**
 * Stage 11.4: require passing an assessment of THIS program. Clear messages first; the
 * database checks again (composite foreign key: same organization and program; guard: the
 * assessment is active, locked so it cannot be archived meanwhile).
 */
export async function addAssessmentRequirement(
  actor: OrgActor,
  programId: string,
  assessmentId: string,
): Promise<{ id: string }> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      await lockProgram(tx, actor, programId);
      const [assessment] = await tx
        .select({ status: assessments.status })
        .from(assessments)
        .where(
          and(
            eq(assessments.id, assessmentId),
            eq(assessments.organizationId, actor.org.id),
            eq(assessments.programId, programId),
          ),
        )
        .limit(1);
      // Not in this program (or another organization's): 404.
      if (!assessment) throw new NotFoundError("Assessment not found in this program.");
      if (assessment.status === "archived") {
        throw new RuleViolationError("Only active assessments of this program can be required.");
      }
      const [row] = await tx
        .insert(credentialRequirements)
        .values({
          organizationId: actor.org.id,
          programId,
          kind: "pass_assessment",
          assessmentId,
          createdByUserId: actor.user.id,
        })
        .returning({ id: credentialRequirements.id });
      await audit(tx, actor, "requirement.created", row.id, {
        programId,
        kind: "pass_assessment",
        assessmentId,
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
