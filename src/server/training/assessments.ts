import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  PROGRAM_STATUSES,
  assessmentCriteria,
  assessments,
  programs,
  type ProgramStatus,
} from "@/server/db/schema";
import { NotFoundError } from "@/server/errors";
import { conflictFor, dbContext, idParam, optionalText, type OrgActor } from "./common";

/**
 * Assessments (Stage 11.2): scored assessments of a program, optionally linked to one of its
 * courses, with 1-50 criteria. Design: docs/stage-11-design.md.
 *
 * - The app role may only READ the tables (RLS: staff of the organization). Every change goes
 *   through a trusted database function (drizzle/0026_assessments.sql) that checks the caller is
 *   owner/admin/coordinator in their CURRENT organization, validates, writes and records the
 *   audit event in the same transaction.
 * - Learners never read the tables: listMyAssessments uses app.my_assessments (their own
 *   visible enrollment only).
 * - Whole numbers only; the total possible points is always calculated, never typed in.
 */

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

export interface AssessmentCriterion {
  id: string;
  position: number;
  name: string;
  maxPoints: number;
}

export interface AssessmentSummary {
  id: string;
  programId: string;
  courseId: string | null;
  title: string;
  passMark: number;
  maxAttempts: number;
  status: ProgramStatus;
  criteriaCount: number;
  possiblePoints: number;
}

export interface Assessment extends AssessmentSummary {
  description: string | null;
  criteria: AssessmentCriterion[];
  createdAt: Date;
  updatedAt: Date;
}

export interface MyAssessment {
  id: string;
  title: string;
  description: string | null;
  courseName: string | null;
  passMark: number;
  maxAttempts: number;
  possiblePoints: number;
  criteria: { name: string; maxPoints: number }[];
}

// --------------------------------------------------------------------------- validation

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const titleField = z
  .string({ message: "Please enter a title." })
  .trim()
  .min(1, { message: "Please enter a title." })
  .max(200, { message: "Title must be 200 characters or fewer." })
  .refine((v) => !CONTROL_CHARS.test(v), { message: "Title contains invalid characters." });

const passMarkField = z
  .number({ message: "The pass mark must be a whole number from 1 to 100." })
  .int({ message: "The pass mark must be a whole number from 1 to 100." })
  .min(1, { message: "The pass mark must be a whole number from 1 to 100." })
  .max(100, { message: "The pass mark must be a whole number from 1 to 100." });

const maxAttemptsField = z
  .number({ message: "Maximum attempts must be a whole number from 1 to 10." })
  .int({ message: "Maximum attempts must be a whole number from 1 to 10." })
  .min(1, { message: "Maximum attempts must be a whole number from 1 to 10." })
  .max(10, { message: "Maximum attempts must be a whole number from 1 to 10." });

export const criterionSchema = z
  .object({
    name: z
      .string({ message: "Each criterion needs a name." })
      .trim()
      .min(1, { message: "Each criterion needs a name." })
      .max(200, { message: "Criterion names must be 200 characters or fewer." })
      .refine((v) => !CONTROL_CHARS.test(v), {
        message: "Criterion names contain invalid characters.",
      }),
    maxPoints: z
      .number({ message: "Maximum points must be a whole number from 1 to 1000." })
      .int({ message: "Maximum points must be a whole number from 1 to 1000." })
      .min(1, { message: "Maximum points must be a whole number from 1 to 1000." })
      .max(1000, { message: "Maximum points must be a whole number from 1 to 1000." }),
  })
  .strict();

/** 1-50 criteria with different names (ignoring case) - the database checks the same. */
export const criteriaListSchema = z
  .array(criterionSchema, { message: "Add at least one criterion." })
  .min(1, { message: "Add at least one criterion." })
  .max(50, { message: "An assessment can have at most 50 criteria." })
  .refine((list) => new Set(list.map((c) => c.name.toLowerCase())).size === list.length, {
    message: "Each criterion needs a different name.",
  });

export const assessmentCreateSchema = z
  .object({
    title: titleField,
    description: optionalText(2000, "Description", true).optional(),
    courseId: idParam.nullable().optional(),
    passMark: passMarkField,
    maxAttempts: maxAttemptsField,
    criteria: criteriaListSchema,
  })
  .strict();
export type AssessmentCreateInput = z.infer<typeof assessmentCreateSchema>;

export const assessmentUpdateSchema = z
  .object({
    title: titleField.optional(),
    description: optionalText(2000, "Description", true).optional(),
    courseId: idParam.nullable().optional(),
    passMark: passMarkField.optional(),
    maxAttempts: maxAttemptsField.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "Nothing to change." });
export type AssessmentUpdateInput = z.infer<typeof assessmentUpdateSchema>;

export const assessmentCriteriaSchema = z.object({ criteria: criteriaListSchema }).strict();

export const assessmentStatusSchema = z
  .object({ status: z.enum(PROGRAM_STATUSES, { message: "Choose active or archived." }) })
  .strict();

const CONFLICTS = {
  assessments_program_title_key: {
    field: "title",
    message: "An active assessment with this title already exists in this program.",
  },
  assessment_criteria_name_key: {
    field: "criteria",
    message: "Each criterion needs a different name.",
  },
} as const;

const assessmentNotFound = () => new NotFoundError("Assessment not found.");

function validId(id: string, what: string): string {
  if (!idParam.safeParse(id).success) throw new NotFoundError(`${what} not found.`);
  return id;
}

async function callFunction(tx: Tx, query: ReturnType<typeof sql>): Promise<string | null> {
  const result = await tx.execute<{ id: string | null }>(query);
  return result.rows[0]?.id ?? null;
}

/** JSON for the database functions: exactly the validated fields, in the given order. */
const criteriaJson = (criteria: readonly { name: string; maxPoints: number }[]) =>
  JSON.stringify(criteria.map((c) => ({ name: c.name, maxPoints: c.maxPoints })));

// ------------------------------------------------------------------------------- reads

const summaryColumns = {
  id: assessments.id,
  programId: assessments.programId,
  courseId: assessments.courseId,
  title: assessments.title,
  passMark: assessments.passMark,
  maxAttempts: assessments.maxAttempts,
  status: assessments.status,
  // Fully qualified outer columns: inside the sub-query, unqualified names would bind to c.
  criteriaCount: sql<number>`(SELECT count(*)::int FROM assessment_criteria c
    WHERE c.organization_id = "assessments"."organization_id"
      AND c.assessment_id = "assessments"."id")`,
  possiblePoints: sql<number>`(SELECT COALESCE(sum(c.max_points), 0)::int FROM assessment_criteria c
    WHERE c.organization_id = "assessments"."organization_id"
      AND c.assessment_id = "assessments"."id")`,
};

async function loadAssessment(tx: Tx, actor: OrgActor, id: string): Promise<Assessment> {
  const [row] = await tx
    .select({
      ...summaryColumns,
      description: assessments.description,
      createdAt: assessments.createdAt,
      updatedAt: assessments.updatedAt,
    })
    .from(assessments)
    .where(and(eq(assessments.id, id), eq(assessments.organizationId, actor.org.id)))
    .limit(1);
  if (!row) throw assessmentNotFound();
  const criteria = await tx
    .select({
      id: assessmentCriteria.id,
      position: assessmentCriteria.position,
      name: assessmentCriteria.name,
      maxPoints: assessmentCriteria.maxPoints,
    })
    .from(assessmentCriteria)
    .where(
      and(
        eq(assessmentCriteria.organizationId, actor.org.id),
        eq(assessmentCriteria.assessmentId, id),
      ),
    )
    .orderBy(asc(assessmentCriteria.position));
  return {
    ...row,
    criteriaCount: Number(row.criteriaCount),
    possiblePoints: Number(row.possiblePoints),
    criteria,
  };
}

/** A program's assessments (active first, then by title). Staff only (RLS). */
export async function listAssessments(
  actor: OrgActor,
  programId: string,
): Promise<AssessmentSummary[]> {
  validId(programId, "Program");
  return withDbContext(dbContext(actor), async (tx) => {
    const [program] = await tx
      .select({ id: programs.id })
      .from(programs)
      .where(and(eq(programs.id, programId), eq(programs.organizationId, actor.org.id)))
      .limit(1);
    if (!program) throw new NotFoundError("Program not found.");
    const rows = await tx
      .select(summaryColumns)
      .from(assessments)
      .where(
        and(eq(assessments.organizationId, actor.org.id), eq(assessments.programId, programId)),
      )
      .orderBy(
        sql`CASE ${assessments.status} WHEN 'active' THEN 0 ELSE 1 END`,
        asc(assessments.title),
        asc(assessments.id),
      );
    return rows.map((r) => ({
      ...r,
      criteriaCount: Number(r.criteriaCount),
      possiblePoints: Number(r.possiblePoints),
    }));
  });
}

/** One assessment with its criteria. Staff only (RLS). */
export async function getAssessment(actor: OrgActor, id: string): Promise<Assessment> {
  validId(id, "Assessment");
  return withDbContext(dbContext(actor), (tx) => loadAssessment(tx, actor, id));
}

// ------------------------------------------------------------------------------ writes

/** Owner/admin/coordinator (app.assessment_create). Audit: assessment.created. */
export async function createAssessment(
  actor: OrgActor,
  programId: string,
  input: AssessmentCreateInput,
): Promise<Assessment> {
  validId(programId, "Program");
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const id = await callFunction(
        tx,
        sql`SELECT app.assessment_create(${actor.org.id}::uuid, ${programId}::uuid,
              ${input.courseId ?? null}::uuid, ${input.title}::text,
              ${input.description ?? null}::text, ${input.passMark}::integer,
              ${input.maxAttempts}::integer, ${criteriaJson(input.criteria)}::jsonb) AS id`,
      );
      if (!id) throw new NotFoundError("Program not found.");
      return loadAssessment(tx, actor, id);
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/**
 * Change title / description / course / pass mark / max attempts (only the given fields; the
 * rest stay). app.assessment_update - audit: assessment.updated (changed field names).
 */
export async function updateAssessment(
  actor: OrgActor,
  id: string,
  input: AssessmentUpdateInput,
): Promise<Assessment> {
  validId(id, "Assessment");
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const current = await loadAssessment(tx, actor, id);
      const next = {
        title: input.title ?? current.title,
        description: input.description !== undefined ? input.description : current.description,
        courseId: input.courseId !== undefined ? input.courseId : current.courseId,
        passMark: input.passMark ?? current.passMark,
        maxAttempts: input.maxAttempts ?? current.maxAttempts,
      };
      const done = await callFunction(
        tx,
        sql`SELECT app.assessment_update(${actor.org.id}::uuid, ${id}::uuid,
              ${next.courseId}::uuid, ${next.title}::text, ${next.description}::text,
              ${next.passMark}::integer, ${next.maxAttempts}::integer) AS id`,
      );
      if (!done) throw assessmentNotFound();
      return loadAssessment(tx, actor, id);
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/** Replace all criteria (app.assessment_replace_criteria). Audit: assessment.criteria_changed. */
export async function replaceAssessmentCriteria(
  actor: OrgActor,
  id: string,
  criteria: readonly { name: string; maxPoints: number }[],
): Promise<Assessment> {
  validId(id, "Assessment");
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const done = await callFunction(
        tx,
        sql`SELECT app.assessment_replace_criteria(${actor.org.id}::uuid, ${id}::uuid,
              ${criteriaJson(criteria)}::jsonb) AS id`,
      );
      if (!done) throw assessmentNotFound();
      return loadAssessment(tx, actor, id);
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/** Archive or reactivate (app.assessment_set_status). Audit: archived / reactivated. */
export async function setAssessmentStatus(
  actor: OrgActor,
  id: string,
  status: ProgramStatus,
): Promise<Assessment> {
  validId(id, "Assessment");
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const done = await callFunction(
        tx,
        sql`SELECT app.assessment_set_status(${actor.org.id}::uuid, ${id}::uuid,
              ${status}::public.program_status) AS id`,
      );
      if (!done) throw assessmentNotFound();
      return loadAssessment(tx, actor, id);
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

// ----------------------------------------------------------------------------- learner

/**
 * The CALLING learner's active assessments for one of their own enrollments
 * (app.my_assessments). Another learner's, another organization's or a no-longer-visible
 * enrollment: not found.
 */
export async function listMyAssessments(
  actor: OrgActor,
  enrollmentId: string,
): Promise<MyAssessment[]> {
  validId(enrollmentId, "Enrollment");
  return withDbContext(dbContext(actor), async (tx) => {
    const visible = await tx.execute<{ ok: boolean }>(
      sql`SELECT app.learner_can_view_hours(${actor.org.id}::uuid, ${enrollmentId}::uuid) AS ok`,
    );
    if (!visible.rows[0]?.ok) throw new NotFoundError("Enrollment not found.");
    const result = await tx.execute<{
      assessment_id: string;
      title: string;
      description: string | null;
      course_name: string | null;
      pass_mark: number;
      max_attempts: number;
      possible_points: number;
      criteria: { name: string; maxPoints: number }[];
    }>(sql`SELECT * FROM app.my_assessments(${actor.org.id}::uuid, ${enrollmentId}::uuid)`);
    return result.rows.map((r) => ({
      id: r.assessment_id,
      title: r.title,
      description: r.description,
      courseName: r.course_name,
      passMark: Number(r.pass_mark),
      maxAttempts: Number(r.max_attempts),
      possiblePoints: Number(r.possible_points),
      criteria: r.criteria,
    }));
  });
}
