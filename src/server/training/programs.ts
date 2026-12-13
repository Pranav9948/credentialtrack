import "server-only";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  PROGRAM_STATUSES,
  auditEvents,
  memberships,
  programs,
  users,
  type ProgramStatus,
} from "@/server/db/schema";
import { NotFoundError, RuleViolationError } from "@/server/errors";
import {
  ensureTrainerAssessmentRequirement,
  insertTrainerAssessmentRequirement,
} from "./requirements";
import {
  changedFields,
  conflictFor,
  dbContext,
  idParam,
  nameField,
  optionalText,
  type OrgActor,
} from "./common";

/**
 * Programs (Stage 6.5): courses an organization offers.
 *
 * Every function takes the CHECKED caller (OrgActor) and works only inside that organization:
 * the RLS context is the verified organization id, and every query ALSO filters by it. An id
 * from another organization therefore behaves exactly like an id that does not exist (404).
 * No deletion: programs are archived (and can be unarchived).
 *
 * Stage 11.4: certificate settings - title (default "Certificate of Completion") and validity in
 * whole months (1-120; null = never expires). Settings only: no certificate is issued yet.
 */

export interface Program {
  id: string;
  name: string;
  code: string | null;
  description: string | null;
  status: ProgramStatus;
  certificateTitle: string;
  /** null = certificates never expire. */
  certificateValidityMonths: number | null;
  /** Stage 13.1: receives the program's assessment requests; null = cohort trainers / managers. */
  assessorUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const columns = {
  id: programs.id,
  name: programs.name,
  code: programs.code,
  description: programs.description,
  status: programs.status,
  certificateTitle: programs.certificateTitle,
  certificateValidityMonths: programs.certificateValidityMonths,
  assessorUserId: programs.assessorUserId,
  createdAt: programs.createdAt,
  updatedAt: programs.updatedAt,
};

// ------------------------------------------------------------------------- validation

const codeField = optionalText(50, "Code");
const descriptionField = optionalText(2000, "Description", true);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Stage 11.4: required, trimmed, 1-200 characters, one line. */
export const certificateTitleField = z
  .string({ message: "Certificate title is required." })
  .trim()
  .min(1, { message: "Certificate title is required." })
  .max(200, { message: "Certificate title must be 200 characters or fewer." })
  .refine((v) => !CONTROL_CHARS.test(v), {
    message: "Certificate title contains invalid characters.",
  });

/** Stage 11.4: whole months 1-120, or null for "never expires". */
export const certificateValidityField = z
  .number({ message: "Validity must be a whole number of months." })
  .int({ message: "Validity must be a whole number of months." })
  .min(1, { message: "Validity must be at least 1 month." })
  .max(120, { message: "Validity must be at most 120 months (10 years)." })
  .nullable();

/** Stage 13.1: an assessor's user id, or null for "no assessor". */
export const assessorField = idParam.nullable();

export const programCreateSchema = z
  .object({
    name: nameField,
    assessorUserId: assessorField.optional(),
    code: codeField.optional(),
    description: descriptionField.optional(),
    certificateTitle: certificateTitleField.optional(),
    certificateValidityMonths: certificateValidityField.optional(),
  })
  .strict();

export const programUpdateSchema = z
  .object({
    name: nameField.optional(),
    code: codeField.optional(),
    description: descriptionField.optional(),
    certificateTitle: certificateTitleField.optional(),
    certificateValidityMonths: certificateValidityField.optional(),
    assessorUserId: assessorField.optional(),
    status: z.enum(PROGRAM_STATUSES, { message: "Status must be active or archived." }).optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "Nothing to change.",
  });

export const programListQuerySchema = z
  .object({
    status: z
      .enum(["active", "archived", "all"], { message: "Status must be active, archived or all." })
      .optional(),
  })
  .strict();

export type ProgramCreateInput = z.infer<typeof programCreateSchema>;
export type ProgramUpdateInput = z.infer<typeof programUpdateSchema>;

const CONFLICTS = {
  programs_organization_name_key: {
    field: "name",
    message: "A program with this name already exists.",
  },
  programs_organization_code_key: {
    field: "code",
    message: "A program with this code already exists.",
  },
} as const;

const notFound = () => new NotFoundError("Program not found.");

const NOT_AN_ASSESSOR = "Only active assessors can be chosen as the program's assessor.";

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

/** Stage 13.1: refuses anyone who is not an active assessor here (the database checks again). */
async function checkAssessor(tx: Tx, actor: OrgActor, userId: string | null | undefined) {
  if (userId === null || userId === undefined) return;
  const [member] = await tx
    .select({ role: memberships.role, status: memberships.status })
    .from(memberships)
    .where(and(eq(memberships.organizationId, actor.org.id), eq(memberships.userId, userId)))
    .limit(1);
  if (!member || member.status !== "active" || member.role !== "assessor") {
    throw new RuleViolationError(NOT_AN_ASSESSOR, {
      fieldErrors: { assessorUserId: NOT_AN_ASSESSOR },
    });
  }
}

export interface AssessorOption {
  userId: string;
  name: string;
  email: string | null;
}

/** Stage 13.1: the organization's active assessors (choices for a program's assessor). */
export async function listAssessorOptions(actor: OrgActor): Promise<AssessorOption[]> {
  return withDbContext(dbContext(actor), (tx) =>
    tx
      .select({ userId: memberships.userId, name: users.name, email: users.email })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(
        and(
          eq(memberships.organizationId, actor.org.id),
          eq(memberships.status, "active"),
          eq(memberships.role, "assessor"),
        ),
      )
      .orderBy(asc(users.name)),
  );
}

// ---------------------------------------------------------------------------- reads

/** The organization's programs, sorted by name. Default: active ones only. */
export async function listPrograms(
  actor: OrgActor,
  status: ProgramStatus | "all" = "active",
): Promise<Program[]> {
  return withDbContext(dbContext(actor), (tx) =>
    tx
      .select(columns)
      .from(programs)
      .where(
        and(
          eq(programs.organizationId, actor.org.id),
          status === "all" ? undefined : eq(programs.status, status),
        ),
      )
      .orderBy(asc(programs.name)),
  );
}

export async function getProgram(actor: OrgActor, id: string): Promise<Program> {
  const [row] = await withDbContext(dbContext(actor), (tx) =>
    tx
      .select(columns)
      .from(programs)
      .where(and(eq(programs.id, id), eq(programs.organizationId, actor.org.id)))
      .limit(1),
  );
  if (!row) throw notFound();
  return row;
}

// ---------------------------------------------------------------------------- writes

export async function createProgram(actor: OrgActor, input: ProgramCreateInput): Promise<Program> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      await checkAssessor(tx, actor, input.assessorUserId);
      const [row] = await tx
        .insert(programs)
        .values({
          organizationId: actor.org.id,
          name: input.name,
          code: input.code ?? null,
          description: input.description ?? null,
          ...(input.certificateTitle !== undefined && { certificateTitle: input.certificateTitle }),
          certificateValidityMonths: input.certificateValidityMonths ?? null,
          assessorUserId: input.assessorUserId ?? null,
          createdByUserId: actor.user.id,
        })
        .returning(columns);
      await tx.insert(auditEvents).values({
        organizationId: actor.org.id,
        actorUserId: actor.user.id,
        action: "program.created",
        targetType: "program",
        targetId: row.id,
        details: { name: row.name, code: row.code, assessorUserId: row.assessorUserId },
      });
      // Stage 13: every program requires the trainer's assessment (plus its courses, which
      // courses.ts adds as they are created).
      await insertTrainerAssessmentRequirement(tx, actor, row.id);
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}

/**
 * Changes name/code/description, the certificate settings (Stage 11.4) and/or status (archive / unarchive). Audit: program.updated
 * (names of the changed fields, never their values), program.archived, program.unarchived.
 * Unchanged values are not written and not audited.
 */
export async function updateProgram(
  actor: OrgActor,
  id: string,
  input: ProgramUpdateInput,
): Promise<Program> {
  try {
    return await withDbContext(dbContext(actor), async (tx) => {
      const [current] = await tx
        .select(columns)
        .from(programs)
        .where(and(eq(programs.id, id), eq(programs.organizationId, actor.org.id)))
        .for("update")
        .limit(1);
      if (!current) throw notFound();

      const changed = changedFields(current, input);
      if (changed.length === 0) return current;
      if (changed.includes("assessorUserId")) await checkAssessor(tx, actor, input.assessorUserId);

      const set = Object.fromEntries(changed.map((field) => [field, input[field]]));
      const [row] = await tx
        .update(programs)
        .set(set)
        .where(and(eq(programs.id, id), eq(programs.organizationId, actor.org.id)))
        .returning(columns);
      if (!row) throw notFound();

      const audit = (action: string, details: Record<string, unknown>) =>
        tx.insert(auditEvents).values({
          organizationId: actor.org.id,
          actorUserId: actor.user.id,
          action,
          targetType: "program",
          targetId: id,
          details,
        });
      const fields = changed.filter((f) => f !== "status");
      if (fields.length > 0) await audit("program.updated", { fields });
      // Stage 13.1: who the assessor is now (user ids only).
      if (changed.includes("assessorUserId")) {
        await audit("program.assessor_changed", {
          from: current.assessorUserId,
          to: row.assessorUserId,
        });
      }
      if (changed.includes("status")) {
        await audit(row.status === "archived" ? "program.archived" : "program.unarchived", {
          from: current.status,
          to: row.status,
        });
        // Stage 13: an unarchived program requires the trainer's assessment again.
        if (row.status === "active") await ensureTrainerAssessmentRequirement(tx, actor, id);
      }
      return row;
    });
  } catch (error) {
    throw conflictFor(error, CONFLICTS) ?? error;
  }
}
