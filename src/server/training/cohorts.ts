import "server-only";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  COHORT_STATUSES,
  auditEvents,
  cohortTrainers,
  cohorts,
  enrollments,
  programs,
  type CohortStatus,
} from "@/server/db/schema";
import { NotFoundError, RuleViolationError, ValidationError } from "@/server/errors";
import { changedFields, conflictFor, dbContext, idParam, nameField, type OrgActor } from "./common";

/**
 * Cohorts (Stage 6.5): runs / intakes of a program. Same organization rules as programs.
 * The status rules below are ALSO enforced by the database (app.cohorts_guard in
 * drizzle/0007_programs_cohorts.sql); this service checks first to give a clear message.
 */

/** Allowed status changes. completed and cancelled are final: the cohort is then frozen. */
export const COHORT_TRANSITIONS: Readonly<Record<CohortStatus, readonly CohortStatus[]>> = {
  planned: ["active", "cancelled"],
  active: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};
export const INITIAL_COHORT_STATUSES = ["planned", "active"] as const;
const isFinal = (status: CohortStatus) => COHORT_TRANSITIONS[status].length === 0;

export interface Cohort {
  id: string;
  programId: string;
  name: string;
  /** YYYY-MM-DD (a calendar date, no time zone). */
  startDate: string;
  endDate: string;
  status: CohortStatus;
  createdAt: Date;
  updatedAt: Date;
}

const columns = {
  id: cohorts.id,
  programId: cohorts.programId,
  name: cohorts.name,
  startDate: cohorts.startDate,
  endDate: cohorts.endDate,
  status: cohorts.status,
  createdAt: cohorts.createdAt,
  updatedAt: cohorts.updatedAt,
};

// ------------------------------------------------------------------------- validation

const dateField = (label: string) =>
  z.iso.date({ message: `${label} must be a date (YYYY-MM-DD).` });

const END_BEFORE_START = "End date cannot be before the start date.";

export const cohortCreateSchema = z
  .object({
    name: nameField,
    startDate: dateField("Start date"),
    endDate: dateField("End date"),
    status: z
      .enum(INITIAL_COHORT_STATUSES, { message: "A new cohort must start as planned or active." })
      .optional(),
  })
  .strict()
  .refine((v) => v.endDate >= v.startDate, { message: END_BEFORE_START, path: ["endDate"] });

export const cohortUpdateSchema = z
  .object({
    name: nameField.optional(),
    startDate: dateField("Start date").optional(),
    endDate: dateField("End date").optional(),
    status: z.enum(COHORT_STATUSES, { message: "Invalid status." }).optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "Nothing to change.",
  });

export type CohortCreateInput = z.infer<typeof cohortCreateSchema>;
export type CohortUpdateInput = z.infer<typeof cohortUpdateSchema>;

const CONFLICTS = {
  cohorts_program_name_key: {
    field: "name",
    message: "A cohort with this name already exists in this program.",
  },
} as const;

const cohortNotFound = () => new NotFoundError("Cohort not found.");
const programNotFound = () => new NotFoundError("Program not found.");

// ---------------------------------------------------------------------------- reads

/** A program's cohorts (program must be in this organization), by start date then name. */
export async function listCohorts(actor: OrgActor, programId: string): Promise<Cohort[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const [program] = await tx
      .select({ id: programs.id })
      .from(programs)
      .where(and(eq(programs.id, programId), eq(programs.organizationId, actor.org.id)))
      .limit(1);
    if (!program) throw programNotFound();
    return tx
      .select(columns)
      .from(cohorts)
      .where(and(eq(cohorts.organizationId, actor.org.id), eq(cohorts.programId, programId)))
      .orderBy(asc(cohorts.startDate), asc(cohorts.name));
  });
}

/** A cohort in the organization-wide list (Stage 8.5). */
export interface OrgCohortListItem {
  id: string;
  name: string;
  status: CohortStatus;
  startDate: string;
  endDate: string;
  program: { id: string; name: string; status: "active" | "archived" };
  /** Enrollments with status "active". */
  activeLearners: number;
  /** Trainer assignments with status "active". */
  trainers: number;
}

export const orgCohortFilterSchema = z
  .object({
    status: z
      .enum([...COHORT_STATUSES, "all"])
      .catch("all")
      .default("all"),
    programId: idParam.optional().catch(undefined),
  })
  .strip();
export type OrgCohortFilter = z.infer<typeof orgCohortFilterSchema>;

/**
 * Every cohort of the organization (optionally one status / one program), newest start date
 * first, with its program and live counts. Staff only (the page checks cohorts:view; RLS
 * shows a learner nothing here). Invalid filter values fall back to "all" (they come from
 * the URL).
 */
export async function listOrgCohorts(
  actor: OrgActor,
  filter: Partial<OrgCohortFilter> = {},
): Promise<OrgCohortListItem[]> {
  const { status, programId } = orgCohortFilterSchema.parse(filter);
  return withDbContext(dbContext(actor), async (tx) => {
    const rows = await tx
      .select({
        id: cohorts.id,
        name: cohorts.name,
        status: cohorts.status,
        startDate: cohorts.startDate,
        endDate: cohorts.endDate,
        programId: programs.id,
        programName: programs.name,
        programStatus: programs.status,
        activeLearners: sql<number>`(
          SELECT count(*)::int FROM ${enrollments}
           WHERE ${enrollments.organizationId} = ${cohorts.organizationId}
             AND ${enrollments.cohortId} = ${cohorts.id}
             AND ${enrollments.status} = 'active')`,
        trainers: sql<number>`(
          SELECT count(*)::int FROM ${cohortTrainers}
           WHERE ${cohortTrainers.organizationId} = ${cohorts.organizationId}
             AND ${cohortTrainers.cohortId} = ${cohorts.id}
             AND ${cohortTrainers.status} = 'active')`,
      })
      .from(cohorts)
      .innerJoin(
        programs,
        and(
          eq(programs.organizationId, cohorts.organizationId),
          eq(programs.id, cohorts.programId),
        ),
      )
      .where(
        and(
          eq(cohorts.organizationId, actor.org.id),
          status === "all" ? undefined : eq(cohorts.status, status),
          programId ? eq(cohorts.programId, programId) : undefined,
        ),
      )
      .orderBy(desc(cohorts.startDate), asc(cohorts.name), asc(cohorts.id));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      startDate: r.startDate,
      endDate: r.endDate,
      program: { id: r.programId, name: r.programName, status: r.programStatus },
      activeLearners: Number(r.activeLearners),
      trainers: Number(r.trainers),
    }));
  });
}

export async function getCohort(actor: OrgActor, id: string): Promise<Cohort> {
  const [row] = await withDbContext(dbContext(actor), (tx) =>
    tx
      .select(columns)
      .from(cohorts)
      .where(and(eq(cohorts.id, id), eq(cohorts.organizationId, actor.org.id)))
      .limit(1),
  );
  if (!row) throw cohortNotFound();
  return row;
}

// ---------------------------------------------------------------------------- writes

export async function createCohort(
  actor: OrgActor,
  programId: string,
  input: CohortCreateInput,
): Promise<Cohort> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [program] = await tx
        .select({ status: programs.status })
        .from(programs)
        .where(and(eq(programs.id, programId), eq(programs.organizationId, actor.org.id)))
        .limit(1);
      if (!program) throw programNotFound();
      if (program.status === "archived") {
        throw new RuleViolationError("Archived programs cannot receive new cohorts.");
      }

      const [row] = await tx
        .insert(cohorts)
        .values({
          organizationId: actor.org.id,
          programId,
          name: input.name,
          startDate: input.startDate,
          endDate: input.endDate,
          status: input.status ?? "planned",
          createdByUserId: actor.user.id,
        })
        .returning(columns);
      await tx.insert(auditEvents).values({
        organizationId: actor.org.id,
        actorUserId: actor.user.id,
        action: "cohort.created",
        targetType: "cohort",
        targetId: row.id,
        details: { programId, name: row.name, status: row.status },
      });
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/**
 * Changes name/dates and/or status. Completed and cancelled cohorts are frozen. Audit:
 * cohort.updated (names of changed fields) and cohort.status_changed ({ from, to }).
 */
export async function updateCohort(
  actor: OrgActor,
  id: string,
  input: CohortUpdateInput,
): Promise<Cohort> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [current] = await tx
        .select(columns)
        .from(cohorts)
        .where(and(eq(cohorts.id, id), eq(cohorts.organizationId, actor.org.id)))
        .for("update")
        .limit(1);
      if (!current) throw cohortNotFound();

      if (isFinal(current.status)) {
        throw new RuleViolationError("Completed or cancelled cohorts cannot be changed.");
      }
      const startDate = input.startDate ?? current.startDate;
      const endDate = input.endDate ?? current.endDate;
      if (endDate < startDate) {
        throw new ValidationError("Please check the highlighted fields.", {
          fieldErrors: { endDate: END_BEFORE_START },
        });
      }
      if (
        input.status !== undefined &&
        input.status !== current.status &&
        !COHORT_TRANSITIONS[current.status].includes(input.status)
      ) {
        throw new RuleViolationError("That cohort status change is not allowed.", {
          fieldErrors: {
            status: `A ${current.status} cohort can only become: ${COHORT_TRANSITIONS[current.status].join(" or ")}.`,
          },
        });
      }

      const changed = changedFields(current, input);
      if (changed.length === 0) return current;

      const set = Object.fromEntries(changed.map((field) => [field, input[field]]));
      const [row] = await tx
        .update(cohorts)
        .set(set)
        .where(and(eq(cohorts.id, id), eq(cohorts.organizationId, actor.org.id)))
        .returning(columns);
      if (!row) throw cohortNotFound();

      const audit = (action: string, details: Record<string, unknown>) =>
        tx.insert(auditEvents).values({
          organizationId: actor.org.id,
          actorUserId: actor.user.id,
          action,
          targetType: "cohort",
          targetId: id,
          details,
        });
      const fields = changed.filter((f) => f !== "status");
      if (fields.length > 0) await audit("cohort.updated", { fields });
      if (changed.includes("status")) {
        await audit("cohort.status_changed", { from: current.status, to: row.status });
      }
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}
