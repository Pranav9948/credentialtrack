import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  PROGRAM_STATUSES,
  auditEvents,
  courses,
  modules,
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
import { assertSameItems, moved, type Direction } from "./ordering";

/**
 * Modules (Stage 7.4): the modules of a course, in order. Same rules as courses. Module writes
 * lock the course first, then modules (they never lock the program, so the global lock order
 * program -> course -> module holds). Archived courses accept no new or unarchived modules.
 */

export interface Module {
  id: string;
  courseId: string;
  name: string;
  description: string | null;
  position: number;
  status: ProgramStatus;
  createdAt: Date;
  updatedAt: Date;
}

const columns = {
  id: modules.id,
  courseId: modules.courseId,
  name: modules.name,
  description: modules.description,
  position: modules.position,
  status: modules.status,
  createdAt: modules.createdAt,
  updatedAt: modules.updatedAt,
};

export const moduleCreateSchema = z
  .object({
    name: nameField,
    description: optionalText(2000, "Description", true).optional(),
  })
  .strict();
export const moduleUpdateSchema = z
  .object({
    name: nameField.optional(),
    description: optionalText(2000, "Description", true).optional(),
    status: z.enum(PROGRAM_STATUSES, { message: "Status must be active or archived." }).optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "Nothing to change." });
export type ModuleCreateInput = z.infer<typeof moduleCreateSchema>;
export type ModuleUpdateInput = z.infer<typeof moduleUpdateSchema>;

const CONFLICTS = {
  modules_course_name_key: {
    field: "name",
    message: "A module with this name already exists in this course.",
  },
  modules_course_position_key: {
    field: "ids",
    message: "The order was changed at the same time. Please try again.",
  },
} as const;

const moduleNotFound = () => new NotFoundError("Module not found.");
const courseNotFound = () => new NotFoundError("Course not found.");
const ARCHIVED_COURSE = "Archived courses cannot receive new or unarchived modules.";

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

async function lockCourse(tx: Tx, actor: OrgActor, courseId: string) {
  const [course] = await tx
    .select({ status: courses.status })
    .from(courses)
    .where(and(eq(courses.id, courseId), eq(courses.organizationId, actor.org.id)))
    .for("update")
    .limit(1);
  if (!course) throw courseNotFound();
  return course;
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
    targetType: "module",
    targetId,
    details,
  });
}

// ---------------------------------------------------------------------------- reads

export async function listModules(actor: OrgActor, courseId: string): Promise<Module[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [course] = await tx
      .select({ id: courses.id })
      .from(courses)
      .where(and(eq(courses.id, courseId), eq(courses.organizationId, actor.org.id)))
      .limit(1);
    if (!course) throw courseNotFound();
    return tx
      .select(columns)
      .from(modules)
      .where(and(eq(modules.organizationId, actor.org.id), eq(modules.courseId, courseId)))
      .orderBy(asc(modules.position), asc(modules.name));
  });
}

export async function getModule(actor: OrgActor, id: string): Promise<Module> {
  const [row] = await withDbContext(dbContext(actor), (tx) =>
    tx
      .select(columns)
      .from(modules)
      .where(and(eq(modules.id, id), eq(modules.organizationId, actor.org.id)))
      .limit(1),
  );
  if (!row) throw moduleNotFound();
  return row;
}

// ---------------------------------------------------------------------------- writes

export async function createModule(
  actor: OrgActor,
  courseId: string,
  input: ModuleCreateInput,
): Promise<Module> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const course = await lockCourse(tx, actor, courseId);
      if (course.status === "archived") throw new RuleViolationError(ARCHIVED_COURSE);
      const [{ next }] = await tx
        .select({ next: sql<number>`coalesce(max(${modules.position}) + 1, 0)::int` })
        .from(modules)
        .where(and(eq(modules.organizationId, actor.org.id), eq(modules.courseId, courseId)));
      const [row] = await tx
        .insert(modules)
        .values({
          organizationId: actor.org.id,
          courseId,
          name: input.name,
          description: input.description ?? null,
          position: next,
          createdByUserId: actor.user.id,
        })
        .returning(columns);
      await audit(tx, actor, "module.created", row.id, { courseId, name: row.name });
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

export async function updateModule(
  actor: OrgActor,
  id: string,
  input: ModuleUpdateInput,
): Promise<Module> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [ref] = await tx
        .select({ courseId: modules.courseId })
        .from(modules)
        .where(and(eq(modules.id, id), eq(modules.organizationId, actor.org.id)))
        .limit(1);
      if (!ref) throw moduleNotFound();
      const course = await lockCourse(tx, actor, ref.courseId);
      const [current] = await tx
        .select(columns)
        .from(modules)
        .where(and(eq(modules.id, id), eq(modules.organizationId, actor.org.id)))
        .for("update")
        .limit(1);
      if (!current) throw moduleNotFound();

      const changed = changedFields(current, input);
      if (changed.length === 0) return current;
      if (changed.includes("status") && input.status === "active" && course.status === "archived") {
        throw new RuleViolationError(ARCHIVED_COURSE);
      }
      const set = Object.fromEntries(changed.map((f) => [f, input[f]]));
      const [row] = await tx
        .update(modules)
        .set(set)
        .where(and(eq(modules.id, id), eq(modules.organizationId, actor.org.id)))
        .returning(columns);
      if (!row) throw moduleNotFound();

      const fields = changed.filter((f) => f !== "status");
      if (fields.length > 0) await audit(tx, actor, "module.updated", id, { fields });
      if (changed.includes("status")) {
        await audit(
          tx,
          actor,
          row.status === "archived" ? "module.archived" : "module.unarchived",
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
  courseId: string,
  next: (current: string[]) => string[],
): Promise<Module[]> {
  await lockCourse(tx, actor, courseId);
  const rows = await tx
    .select({ id: modules.id, position: modules.position })
    .from(modules)
    .where(and(eq(modules.organizationId, actor.org.id), eq(modules.courseId, courseId)))
    .orderBy(asc(modules.position), asc(modules.name))
    .for("update");
  const current = rows.map((r) => r.id);
  const order = next(current);
  assertSameItems(current, order, "module of this course");
  const before = new Map(rows.map((r) => [r.id, r.position]));
  let changed = false;
  for (const [position, id] of order.entries()) {
    if (before.get(id) === position) continue;
    changed = true;
    await tx
      .update(modules)
      .set({ position })
      .where(and(eq(modules.id, id), eq(modules.organizationId, actor.org.id)));
  }
  if (changed)
    await audit(tx, actor, "module.reordered", courseId, { courseId, count: order.length });
  return tx
    .select(columns)
    .from(modules)
    .where(and(eq(modules.organizationId, actor.org.id), eq(modules.courseId, courseId)))
    .orderBy(asc(modules.position));
}

export async function reorderModules(
  actor: OrgActor,
  courseId: string,
  ids: string[],
): Promise<Module[]> {
  try {
    return await withDbContext(dbContext(actor), (tx) =>
      applyOrder(tx, actor, courseId, () => ids),
    );
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

export async function moveModule(
  actor: OrgActor,
  id: string,
  direction: Direction,
): Promise<Module[]> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [ref] = await tx
        .select({ courseId: modules.courseId })
        .from(modules)
        .where(and(eq(modules.id, id), eq(modules.organizationId, actor.org.id)))
        .limit(1);
      if (!ref) throw moduleNotFound();
      return applyOrder(tx, actor, ref.courseId, (current) => moved(current, id, direction));
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}
