import "server-only";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { FILE_TYPES } from "@/lib/file-rules";
import { withDbContext } from "@/server/db/context";
import {
  assistantMaterials,
  auditEvents,
  courses,
  materials,
  modules,
  programs,
  users,
  type AssistantMaterialStatus,
  type AssistantReadFailure,
} from "@/server/db/schema";
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  UnavailableError,
  ValidationError,
  databaseErrorCode,
  toAppError,
} from "@/server/errors";
import { isTemporarilyUnavailable } from "@/server/training/certificate-register";
import { dbContext, idParam, type OrgActor } from "@/server/training/common";

/**
 * Staff side of the AI assistant (Stage 14.4): which materials it may use, and its switch.
 *
 * - Every function takes a caller ALREADY checked for assistant:review (assistant:switch for the
 *   switch). The organization comes from that caller, never from the browser.
 * - The first statement of every transaction asks PostgreSQL again for the caller's role, so
 *   someone who has just lost it is refused and not shown an empty list.
 * - Approving, withdrawing and the switch are functions of drizzle/0059_assistant.sql, which
 *   check the role and the organization once more and write the audit entry.
 * - The text read from a file is never loaded here: the app role has no right to it at all.
 *   The page shows codes and the number of text pieces.
 * - Nothing here calls the model, reads a file or starts the reading job.
 */

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

const REVIEWERS = ["owner", "admin", "coordinator"] as const;
const SWITCHERS = ["owner", "admin"] as const;

const NO_REVIEW = "Only owners, admins and coordinators can review materials for the assistant.";
const NO_SWITCH = "Only owners and admins can turn the assistant on or off.";
const NOT_FOUND = "Material not found, or no longer available.";
const UNAVAILABLE = "The assistant settings are not available right now. Please try again.";

/** What the assistant can read (the same list as app.assistant_approve_material). */
const READABLE: string[] = [
  FILE_TYPES.pdf.mimeType,
  FILE_TYPES.docx.mimeType,
  FILE_TYPES.pptx.mimeType,
];

export const REVIEW_FILTERS = ["all", "open", "approved", "failed"] as const;
export type ReviewFilter = (typeof REVIEW_FILTERS)[number];
export const REVIEW_PAGE_SIZE = 50;

export interface ReviewItem {
  id: string;
  title: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  programName: string;
  courseName: string;
  moduleName: string | null;
  /** PDF, Word and PowerPoint only. */
  readable: boolean;
  /** Why an approved material is not used although it is approved. */
  notInUse: "material_archived" | "training_archived" | null;
  /** null = not approved, so the assistant does not use it. */
  approval: {
    at: Date;
    /** null = the person is no longer a member here, or was deleted. */
    byName: string | null;
    status: AssistantMaterialStatus;
    failure: AssistantReadFailure | null;
    /** Number of text pieces, never the text. */
    pieces: number | null;
  } | null;
}

export interface ReviewPage {
  enabled: boolean;
  items: ReviewItem[];
  counts: Record<ReviewFilter, number>;
  filter: ReviewFilter;
  page: number;
  pages: number;
}

/** The page's query string (pure). Anything unknown falls back to the first page of everything. */
export function parseReviewQuery(raw: Record<string, unknown>): {
  filter: ReviewFilter;
  page: number;
} {
  const one = (key: string) => {
    const value = Object.hasOwn(raw, key) ? raw[key] : undefined;
    const first: unknown = Array.isArray(value) ? value[0] : value;
    return typeof first === "string" ? first : "";
  };
  const page = one("page");
  return {
    filter: REVIEW_FILTERS.find((f) => f === one("show")) ?? "all",
    page: /^[1-9]\d{0,5}$/.test(page) ? Number(page) : 1,
  };
}

// ------------------------------------------------------------------------------- helpers

/** One transaction as the caller, with the role checked in it first. Errors are safe to show. */
async function asRole<T>(
  actor: OrgActor,
  roles: readonly string[],
  refusal: string,
  fn: (tx: Tx) => Promise<T>,
  readOnly = false,
): Promise<T> {
  try {
    return await withDbContext(
      dbContext(actor),
      async (tx) => {
        const { rows } = await tx.execute<{ allowed: boolean }>(
          sql`SELECT app.has_org_role(${actor.org.id}::uuid,
                                      ${`{${roles.join(",")}}`}::public.member_role[]) AS allowed`,
        );
        if (rows[0]?.allowed !== true) throw new ForbiddenError(refusal);
        return fn(tx);
      },
      readOnly ? { isolationLevel: "repeatable read", accessMode: "read only" } : {},
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (isTemporarilyUnavailable(error)) throw new UnavailableError(UNAVAILABLE, { cause: error });
    if (databaseErrorCode(error) === "42501") throw new ForbiddenError(refusal, { cause: error });
    throw toAppError(error);
  }
}

function materialIdOf(value: string): string {
  const parsed = idParam.safeParse(value);
  if (!parsed.success) throw new NotFoundError(NOT_FOUND);
  return parsed.data;
}

// ------------------------------------------------------------------------------- reading

/** One page of the organization's materials with their state for the assistant, newest first. */
export async function getReviewPage(
  actor: OrgActor,
  query: { filter: ReviewFilter; page: number },
): Promise<ReviewPage> {
  const orgId = actor.org.id;
  return asRole(
    actor,
    REVIEWERS,
    NO_REVIEW,
    async (tx) => {
      const status = await tx.execute<{ enabled: boolean }>(
        sql`SELECT enabled FROM app.assistant_status(${orgId}::uuid)`,
      );
      const approved = isNotNull(assistantMaterials.materialId);
      const approvalOfMaterial = and(
        eq(assistantMaterials.organizationId, materials.organizationId),
        eq(assistantMaterials.materialId, materials.id),
      );
      const matches: Record<Exclude<ReviewFilter, "all">, SQL | undefined> = {
        open: and(isNull(assistantMaterials.materialId), inArray(materials.mimeType, READABLE)),
        approved,
        failed: eq(assistantMaterials.status, "failed"),
      };
      // An archived material can still have an approval that someone wants to take back.
      const listed = and(
        eq(materials.organizationId, orgId),
        or(eq(materials.status, "available"), approved),
      );
      const countOf = (filter: keyof typeof matches) =>
        sql<number>`(count(*) FILTER (WHERE ${matches[filter]}))::int`;
      const [counts] = await tx
        .select({
          all: sql<number>`count(*)::int`,
          open: countOf("open"),
          approved: countOf("approved"),
          failed: countOf("failed"),
        })
        .from(materials)
        .leftJoin(assistantMaterials, approvalOfMaterial)
        .where(listed);

      const pages = Math.max(1, Math.ceil(counts[query.filter] / REVIEW_PAGE_SIZE));
      const page = Math.min(query.page, pages);
      const rows = await tx
        .select({
          id: materials.id,
          title: materials.title,
          fileName: materials.fileName,
          mimeType: materials.mimeType,
          sizeBytes: materials.sizeBytes,
          materialStatus: materials.status,
          programName: programs.name,
          programStatus: programs.status,
          courseName: courses.name,
          courseStatus: courses.status,
          moduleName: modules.name,
          moduleStatus: modules.status,
          approvedAt: assistantMaterials.approvedAt,
          approvedByName: users.name,
          status: assistantMaterials.status,
          failure: assistantMaterials.failureCode,
          pieces: assistantMaterials.chunkCount,
        })
        .from(materials)
        .innerJoin(
          programs,
          and(
            eq(programs.organizationId, materials.organizationId),
            eq(programs.id, materials.programId),
          ),
        )
        .innerJoin(
          courses,
          and(
            eq(courses.organizationId, materials.organizationId),
            eq(courses.id, materials.courseId),
          ),
        )
        .leftJoin(
          modules,
          and(
            eq(modules.organizationId, materials.organizationId),
            eq(modules.id, materials.moduleId),
          ),
        )
        .leftJoin(assistantMaterials, approvalOfMaterial)
        .leftJoin(users, eq(users.id, assistantMaterials.approvedByUserId))
        .where(and(listed, query.filter === "all" ? undefined : matches[query.filter]))
        .orderBy(desc(materials.createdAt), desc(materials.id))
        .limit(REVIEW_PAGE_SIZE)
        .offset((page - 1) * REVIEW_PAGE_SIZE);

      return {
        enabled: status.rows[0]?.enabled === true,
        counts,
        filter: query.filter,
        page,
        pages,
        items: rows.map((r) => ({
          id: r.id,
          title: r.title,
          fileName: r.fileName,
          mimeType: r.mimeType,
          sizeBytes: r.sizeBytes,
          programName: r.programName,
          courseName: r.courseName,
          moduleName: r.moduleName,
          readable: READABLE.includes(r.mimeType),
          notInUse:
            r.materialStatus !== "available"
              ? "material_archived"
              : r.programStatus !== "active" ||
                  r.courseStatus !== "active" ||
                  (r.moduleStatus !== null && r.moduleStatus !== "active")
                ? "training_archived"
                : null,
          approval:
            r.status === null || r.approvedAt === null
              ? null
              : {
                  at: r.approvedAt,
                  byName: r.approvedByName,
                  status: r.status,
                  failure: r.failure,
                  pieces: r.pieces,
                },
        })),
      };
    },
    true,
  );
}

// ------------------------------------------------------------------------------- changes

/**
 * Approves a material, or has it read again after a failure. `confirmed`: the person has checked
 * that the file holds no personal, patient or confidential data (decision A4).
 */
export async function approveForAssistant(
  actor: OrgActor,
  materialId: string,
  confirmed: boolean,
): Promise<AssistantMaterialStatus> {
  const id = materialIdOf(materialId);
  if (confirmed !== true) {
    throw new ValidationError(
      "Please confirm that the material contains no personal, patient or confidential data.",
    );
  }
  return asRole(actor, REVIEWERS, NO_REVIEW, async (tx) => {
    const { rows } = await tx.execute<{ state: AssistantMaterialStatus | null }>(
      sql`SELECT app.assistant_approve_material(${actor.org.id}::uuid, ${id}::uuid, true) AS state`,
    );
    const state = rows[0]?.state;
    if (!state) throw new NotFoundError(NOT_FOUND);
    return state;
  });
}

/** Takes an approval back; the text read from the file is deleted with it. */
async function withdraw(tx: Tx, orgId: string, id: string): Promise<boolean> {
  const { rows } = await tx.execute<{ done: boolean }>(
    sql`SELECT app.assistant_withdraw_material(${orgId}::uuid, ${id}::uuid) AS done`,
  );
  return rows[0]?.done === true;
}

/** false = there was no approval any more (for example, a colleague was faster). */
export async function withdrawFromAssistant(actor: OrgActor, materialId: string): Promise<boolean> {
  const id = materialIdOf(materialId);
  return asRole(actor, REVIEWERS, NO_REVIEW, async (tx) => {
    if (await withdraw(tx, actor.org.id, id)) return true;
    await requireMaterial(tx, actor.org.id, id);
    return false;
  });
}

/**
 * Decides against a material. The database has no "rejected" state: not approved already means
 * not used. So this takes back an approval a colleague may have given in the meantime, or else
 * records the decision in the audit log.
 */
export async function rejectForAssistant(
  actor: OrgActor,
  materialId: string,
): Promise<"withdrawn" | "recorded"> {
  const id = materialIdOf(materialId);
  return asRole(actor, REVIEWERS, NO_REVIEW, async (tx) => {
    if (await withdraw(tx, actor.org.id, id)) return "withdrawn";
    await requireMaterial(tx, actor.org.id, id);
    await tx.insert(auditEvents).values({
      organizationId: actor.org.id,
      actorUserId: actor.user.id,
      action: "assistant.material_rejected",
      targetType: "material",
      targetId: id,
    });
    return "recorded";
  });
}

async function requireMaterial(tx: Tx, orgId: string, id: string): Promise<void> {
  const [row] = await tx
    .select({ id: materials.id })
    .from(materials)
    .where(
      and(
        eq(materials.organizationId, orgId),
        eq(materials.id, id),
        inArray(materials.status, ["available", "archived"]),
      ),
    );
  if (!row) throw new NotFoundError(NOT_FOUND);
}

/** The switch of the whole organization. Off until an owner or admin turns it on. */
export async function setAssistantEnabled(actor: OrgActor, enabled: boolean): Promise<void> {
  await asRole(actor, SWITCHERS, NO_SWITCH, (tx) =>
    tx.execute(sql`SELECT app.assistant_set_enabled(${actor.org.id}::uuid, ${enabled}::boolean)`),
  );
}
