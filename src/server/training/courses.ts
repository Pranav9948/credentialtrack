import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  PROGRAM_STATUSES,
  auditEvents,
  courses,
  programs,
  type ProgramStatus,
} from "@/server/db/schema";
import { NotFoundError, RuleViolationError } from "@/server/errors";
import {
  changedFields,
  conflictFor,
  dbContext,
  nameField,
  optionalText,
  type OrgActor,
} from "./common";
import { archiveCourseRequirements, insertCourseRequirement } from "./requirements";
import { assertSameItems, moved, type Direction } from "./ordering";

/**
 * Courses (Stage 7.4): the courses of a program, in order. Same organization rules as programs
 * (programs:view / programs:manage; RLS and app.courses_guard enforce them again).
 *
 * Lock order (always): program -> courses -> modules. Every write locks the program first.
 * Archived courses accept no new modules; courses of an archived program cannot be created or
 * unarchived. No deletion.
 */

export interface Course {
  id: string;
  programId: string;
  name: string;
  code: string | null;
  description: string | null;
  /** A practical session: marked complete by its trainer, never from materials (0043). */
  isPractical: boolean;
  position: number;
  status: ProgramStatus;
  createdAt: Date;
  updatedAt: Date;
}

const columns = {
  id: courses.id,
  programId: courses.programId,
  name: courses.name,
  code: courses.code,
  description: courses.description,
  isPractical: courses.isPractical,
  position: courses.position,
  status: courses.status,
  createdAt: courses.createdAt,
  updatedAt: courses.updatedAt,
};

export const courseCreateSchema = z
  .object({
    name: nameField,
    code: optionalText(50, "Code").optional(),
    description: optionalText(2000, "Description", true).optional(),
    isPractical: z.boolean({ message: "Practical must be true or false." }).optional(),
  })
  .strict();
export const courseUpdateSchema = z
  .object({
    name: nameField.optional(),
    code: optionalText(50, "Code").optional(),
    description: optionalText(2000, "Description", true).optional(),
    isPractical: z.boolean({ message: "Practical must be true or false." }).optional(),
    status: z.enum(PROGRAM_STATUSES, { message: "Status must be active or archived." }).optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "Nothing to change." });
export type CourseCreateInput = z.infer<typeof courseCreateSchema>;
export type CourseUpdateInput = z.infer<typeof courseUpdateSchema>;

const CONFLICTS = {
  courses_program_name_key: {
    field: "name",
    message: "A course with this name already exists in this program.",
  },
  courses_program_code_key: {
    field: "code",
    message: "A course with this code already exists in this program.",
  },
  courses_program_position_key: {
    field: "ids",
    message: "The order was changed at the same time. Please try again.",
  },
} as const;

const courseNotFound = () => new NotFoundError("Course not found.");
const programNotFound = () => new NotFoundError("Program not found.");

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

/** Lock the program (first in the lock order). Not found / not allowed -> 404. */
async function lockProgram(tx: Tx, actor: OrgActor, programId: string) {
  const [program] = await tx
    .select({ status: programs.status })
    .from(programs)
    .where(and(eq(programs.id, programId), eq(programs.organizationId, actor.org.id)))
    .for("update")
    .limit(1);
  if (!program) throw programNotFound();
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
    targetType: "course",
    targetId,
    details,
  });
}

// ---------------------------------------------------------------------------- reads

export async function listCourses(actor: OrgActor, programId: string): Promise<Course[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [program] = await tx
      .select({ id: programs.id })
      .from(programs)
      .where(and(eq(programs.id, programId), eq(programs.organizationId, actor.org.id)))
      .limit(1);
    if (!program) throw programNotFound();
    return tx
      .select(columns)
      .from(courses)
      .where(and(eq(courses.organizationId, actor.org.id), eq(courses.programId, programId)))
      .orderBy(asc(courses.position), asc(courses.name));
  });
}

export async function getCourse(actor: OrgActor, id: string): Promise<Course> {
  const [row] = await withDbContext(dbContext(actor), (tx) =>
    tx
      .select(columns)
      .from(courses)
      .where(and(eq(courses.id, id), eq(courses.organizationId, actor.org.id)))
      .limit(1),
  );
  if (!row) throw courseNotFound();
  return row;
}

// ---------------------------------------------------------------------------- writes

export async function createCourse(
  actor: OrgActor,
  programId: string,
  input: CourseCreateInput,
): Promise<Course> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const program = await lockProgram(tx, actor, programId);
      if (program.status === "archived") {
        throw new RuleViolationError("Archived programs cannot receive new or unarchived courses.");
      }
      // Program is locked: no concurrent insert can take the same position.
      const [{ next }] = await tx
        .select({ next: sql<number>`coalesce(max(${courses.position}) + 1, 0)::int` })
        .from(courses)
        .where(and(eq(courses.organizationId, actor.org.id), eq(courses.programId, programId)));
      const [row] = await tx
        .insert(courses)
        .values({
          organizationId: actor.org.id,
          programId,
          name: input.name,
          code: input.code ?? null,
          description: input.description ?? null,
          isPractical: input.isPractical ?? false,
          position: next,
          createdByUserId: actor.user.id,
        })
        .returning(columns);
      await audit(tx, actor, "course.created", row.id, {
        programId,
        name: row.name,
        isPractical: row.isPractical,
      });
      // Stage 13: learners must complete every course of the program.
      await insertCourseRequirement(tx, actor, programId, row.id);
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/** Name/code/description and/or archive/unarchive. Audit: course.updated / archived / unarchived. */
export async function updateCourse(
  actor: OrgActor,
  id: string,
  input: CourseUpdateInput,
): Promise<Course> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [ref] = await tx
        .select({ programId: courses.programId })
        .from(courses)
        .where(and(eq(courses.id, id), eq(courses.organizationId, actor.org.id)))
        .limit(1);
      if (!ref) throw courseNotFound();
      const program = await lockProgram(tx, actor, ref.programId);
      const [current] = await tx
        .select(columns)
        .from(courses)
        .where(and(eq(courses.id, id), eq(courses.organizationId, actor.org.id)))
        .for("update")
        .limit(1);
      if (!current) throw courseNotFound();

      const changed = changedFields(current, input);
      if (changed.length === 0) return current;
      if (
        changed.includes("status") &&
        input.status === "active" &&
        program.status === "archived"
      ) {
        throw new RuleViolationError("Archived programs cannot receive new or unarchived courses.");
      }
      // Stage 13: an archived course is no longer required (its requirements are removed
      // first, so the database allows the archive); an unarchived one is required again.
      if (changed.includes("status") && input.status === "archived") {
        await archiveCourseRequirements(tx, actor, ref.programId, id);
      }
      const set = Object.fromEntries(changed.map((f) => [f, input[f]]));
      const [row] = await tx
        .update(courses)
        .set(set)
        .where(and(eq(courses.id, id), eq(courses.organizationId, actor.org.id)))
        .returning(columns);
      if (!row) throw courseNotFound();

      if (changed.includes("status") && row.status === "active") {
        await insertCourseRequirement(tx, actor, ref.programId, id);
      }
      const fields = changed.filter((f) => f !== "status");
      if (fields.length > 0) {
        await audit(tx, actor, "course.updated", id, {
          fields,
          ...(changed.includes("isPractical") ? { isPractical: row.isPractical } : {}),
        });
      }
      if (changed.includes("status")) {
        await audit(
          tx,
          actor,
          row.status === "archived" ? "course.archived" : "course.unarchived",
          id,
          {
            from: current.status,
            to: row.status,
          },
        );
      }
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

async function applyOrder(
  tx: Tx,
  actor: OrgActor,
  programId: string,
  next: (current: string[]) => string[],
): Promise<Course[]> {
  await lockProgram(tx, actor, programId);
  const rows = await tx
    .select({ id: courses.id, position: courses.position })
    .from(courses)
    .where(and(eq(courses.organizationId, actor.org.id), eq(courses.programId, programId)))
    .orderBy(asc(courses.position), asc(courses.name))
    .for("update");
  const current = rows.map((r) => r.id);
  const order = next(current);
  assertSameItems(current, order, "course of this program");
  const before = new Map(rows.map((r) => [r.id, r.position]));
  let changed = false;
  for (const [position, id] of order.entries()) {
    if (before.get(id) === position) continue;
    changed = true;
    await tx
      .update(courses)
      .set({ position })
      .where(and(eq(courses.id, id), eq(courses.organizationId, actor.org.id)));
  }
  if (changed) {
    await audit(tx, actor, "course.reordered", programId, { programId, count: order.length });
  }
  return tx
    .select(columns)
    .from(courses)
    .where(and(eq(courses.organizationId, actor.org.id), eq(courses.programId, programId)))
    .orderBy(asc(courses.position));
}

/** Set the full order: `ids` must be every course of the program exactly once. */
export async function reorderCourses(
  actor: OrgActor,
  programId: string,
  ids: string[],
): Promise<Course[]> {
  try {
    return await withDbContext(dbContext(actor), (tx) =>
      applyOrder(tx, actor, programId, () => ids),
    );
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/** Move one course up or down within its program. */
export async function moveCourse(
  actor: OrgActor,
  id: string,
  direction: Direction,
): Promise<Course[]> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [ref] = await tx
        .select({ programId: courses.programId })
        .from(courses)
        .where(and(eq(courses.id, id), eq(courses.organizationId, actor.org.id)))
        .limit(1);
      if (!ref) throw courseNotFound();
      return applyOrder(tx, actor, ref.programId, (current) => moved(current, id, direction));
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}
