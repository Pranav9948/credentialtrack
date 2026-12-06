import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import {
  AppError,
  ForbiddenError,
  InternalError,
  UnavailableError,
  ValidationError,
  databaseError,
  fromDatabaseError,
} from "@/server/errors";
import { type ExpirySummary, toExpirySummary } from "./certificate-expiry";
import {
  CERTIFICATE_STATES,
  type CertificateState,
  type ExpiryWindow,
  toCertificateDate as date,
  toDays,
  toExpiryWindow,
} from "./certificates";
import { dbContext, idParam, type OrgActor } from "./common";

/**
 * Certificate screens and API (Stage 11.10): the staff certificate register (filtered, sorted
 * and paged IN PostgreSQL), a certificate's staff detail and history, and a learner's own
 * certificates. PostgreSQL decides who may see what (drizzle/0034: owner/admin/coordinator for
 * the register; the learner's own rows only for app.my_certificates) and computes every state
 * with its own clock. This module validates the input (the SAME schema for the page and the
 * API), calls the functions and maps the rows. Verification codes and storage keys are never
 * selected; the revocation reason only reaches managers (detail).
 *
 * Pages, Server Actions and API routes all go through these functions, so the rules are the
 * same everywhere; the database checks them again.
 */
type Actor = OrgActor & { role: OrgAccess["role"] };

// ------------------------------------------------------------------------------- the query

export const REGISTER_STATUSES = [
  "all",
  "valid",
  "expiring_30",
  "expiring_60",
  "expiring_90",
  "expired",
  "revoked",
  "no_expiry",
] as const;
export type RegisterStatus = (typeof REGISTER_STATUSES)[number];

export const REGISTER_SORTS = [
  "issued_desc",
  "issued_asc",
  "expiry_asc",
  "number_asc",
  "holder_asc",
] as const;
export type RegisterSort = (typeof REGISTER_SORTS)[number];

export const REGISTER_DEFAULT_PAGE_SIZE = 25;
export const REGISTER_MAX_PAGE_SIZE = 100;
/** The database refuses offsets beyond 100,000. */
export const REGISTER_MAX_OFFSET = 100_000;
export const LEARNER_SEARCH_MAX = 100;
export const NUMBER_SEARCH_MAX = 40;

const blankToUndefined = (v: unknown) =>
  v === null || (typeof v === "string" && v.trim() === "") ? undefined : v;

/** A calendar date "YYYY-MM-DD" that really exists (1900-2999). */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "Use a date like 2027-01-31." })
  .refine(
    (v) => {
      const d = new Date(`${v}T00:00:00Z`);
      return (
        !Number.isNaN(d.getTime()) &&
        d.toISOString().slice(0, 10) === v &&
        d.getUTCFullYear() >= 1900 &&
        d.getUTCFullYear() <= 2999
      );
    },
    { message: "That date does not exist." },
  );

const text = (max: number, label: string) =>
  z.preprocess(
    blankToUndefined,
    z
      .string()
      .trim()
      .max(max, { message: `${label} can be at most ${max} characters.` })
      .optional(),
  );

/** Every field of the register query (each validated on its own). */
export const registerFields = {
  status: z.preprocess(
    blankToUndefined,
    z.enum(REGISTER_STATUSES, { message: "Unknown status." }).default("all"),
  ),
  program: z.preprocess(blankToUndefined, idParam.optional()),
  learner: text(LEARNER_SEARCH_MAX, "The learner search"),
  number: text(NUMBER_SEARCH_MAX, "The number search"),
  issuedFrom: z.preprocess(blankToUndefined, isoDate.optional()),
  issuedTo: z.preprocess(blankToUndefined, isoDate.optional()),
  expiresFrom: z.preprocess(blankToUndefined, isoDate.optional()),
  expiresTo: z.preprocess(blankToUndefined, isoDate.optional()),
  sort: z.preprocess(
    blankToUndefined,
    z.enum(REGISTER_SORTS, { message: "Unknown sort order." }).default("issued_desc"),
  ),
  page: z.preprocess(
    blankToUndefined,
    z.coerce
      .number({ message: "The page must be a whole number." })
      .int({ message: "The page must be a whole number." })
      .min(1, { message: "The page must be 1 or more." })
      .default(1),
  ),
  pageSize: z.preprocess(
    blankToUndefined,
    z.coerce
      .number({ message: "The page size must be a whole number." })
      .int({ message: "The page size must be a whole number." })
      .min(1, { message: `The page size must be 1 to ${REGISTER_MAX_PAGE_SIZE}.` })
      .max(REGISTER_MAX_PAGE_SIZE, {
        message: `The page size must be 1 to ${REGISTER_MAX_PAGE_SIZE}.`,
      })
      .default(REGISTER_DEFAULT_PAGE_SIZE),
  ),
};

type RangeChecked = {
  issuedFrom?: string;
  issuedTo?: string;
  expiresFrom?: string;
  expiresTo?: string;
  page: number;
  pageSize: number;
};
const checkRanges = <T extends RangeChecked>(q: T, ctx: z.RefinementCtx) => {
  if (q.issuedFrom && q.issuedTo && q.issuedFrom > q.issuedTo) {
    ctx.addIssue({
      code: "custom",
      path: ["issuedTo"],
      message: "The issue date range ends before it starts.",
    });
  }
  if (q.expiresFrom && q.expiresTo && q.expiresFrom > q.expiresTo) {
    ctx.addIssue({
      code: "custom",
      path: ["expiresTo"],
      message: "The expiry date range ends before it starts.",
    });
  }
  if ((q.page - 1) * q.pageSize > REGISTER_MAX_OFFSET) {
    ctx.addIssue({ code: "custom", path: ["page"], message: "That page is too far." });
  }
};

/** The API's query string: unknown parameters or invalid values -> 400 (nothing is guessed). */
export const registerQuerySchema = z.strictObject(registerFields).superRefine(checkRanges);
export type RegisterQuery = z.output<typeof registerQuerySchema>;

export const DEFAULT_REGISTER_QUERY: RegisterQuery = {
  status: "all",
  sort: "issued_desc",
  page: 1,
  pageSize: REGISTER_DEFAULT_PAGE_SIZE,
};

/** The register filters for the page: which fields were rejected (and why). */
export interface ParsedRegisterQuery {
  query: RegisterQuery;
  /** field -> message, for every value that was invalid and therefore ignored. */
  invalid: Record<string, string>;
}

/**
 * The page's query string (pure). Lenient where the API is strict: an invalid value is IGNORED
 * (that filter is off) and reported, the rest still applies. A range that ends before it starts
 * is dropped as a whole; a page that is too far goes back to page 1. Unknown parameters are
 * ignored; Stage 11.8 links (`?filter=expiring_30`) keep working.
 */
export function parseRegisterQuery(raw: Record<string, unknown>): ParsedRegisterQuery {
  const first = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const input: Record<string, unknown> = {};
  for (const key of Object.keys(registerFields)) input[key] = first(raw[key]);
  if (input.status === undefined && raw.filter !== undefined) input.status = first(raw.filter);

  const invalid: Record<string, string> = {};
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(registerFields)) {
    const r = (schema as z.ZodType).safeParse(input[key]);
    if (r.success) {
      out[key] = r.data;
    } else {
      invalid[key] = r.error.issues[0]?.message ?? "Invalid value.";
      out[key] = (schema as z.ZodType).safeParse(undefined).data;
    }
  }
  const query = out as RegisterQuery;
  for (const [from, to, message] of [
    ["issuedFrom", "issuedTo", "The issue date range ends before it starts."],
    ["expiresFrom", "expiresTo", "The expiry date range ends before it starts."],
  ] as const) {
    if (query[from] && query[to] && query[from] > query[to]) {
      invalid[to] = message;
      query[from] = undefined;
      query[to] = undefined;
    }
  }
  if ((query.page - 1) * query.pageSize > REGISTER_MAX_OFFSET) {
    invalid.page = "That page is too far.";
    query.page = 1;
  }
  return { query, invalid };
}

/** Whether any filter (not paging or sorting) is set. */
export function hasRegisterFilters(q: RegisterQuery): boolean {
  return (
    q.status !== "all" ||
    Boolean(
      q.program ||
      q.learner ||
      q.number ||
      q.issuedFrom ||
      q.issuedTo ||
      q.expiresFrom ||
      q.expiresTo,
    )
  );
}

// ------------------------------------------------------------------------------- results

export interface RegisterItem {
  id: string;
  enrollmentId: string;
  number: string;
  title: string;
  holderName: string;
  programId: string;
  programName: string;
  issuedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  state: CertificateState;
  expiryWindow: ExpiryWindow | null;
  daysRemaining: number | null;
}

export interface RegisterPage {
  items: RegisterItem[];
  query: RegisterQuery;
  /** All rows matching the filters (0 when the page is past the end). */
  total: number;
  hasNext: boolean;
  hasPrevious: boolean;
  /** Organization-wide counts (Stage 11.8 summary); only when asked for. */
  summary: ExpirySummary | null;
}

export interface CertificateHistoryEntry {
  at: Date;
  action: string;
  /** null = done by the system (e.g. the expiry job) or a removed user. */
  actorName: string | null;
}

export interface CertificateDetail {
  id: string;
  enrollmentId: string;
  number: string;
  title: string;
  holderName: string;
  programId: string;
  programName: string;
  issuedAt: Date;
  expiresAt: Date | null;
  state: CertificateState;
  expiryWindow: ExpiryWindow | null;
  daysRemaining: number | null;
  requirementCount: number;
  revocation: { revokedAt: Date; revokedByName: string | null; reason: string } | null;
  /** When the PDF was first generated (null = not generated yet). */
  documentCreatedAt: Date | null;
  history: CertificateHistoryEntry[];
}

export interface MyCertificate {
  id: string;
  number: string;
  title: string;
  programName: string;
  issuedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  state: CertificateState;
  expiryWindow: ExpiryWindow | null;
  daysRemaining: number | null;
  /** Whether the learner may download the PDF now (the download route checks again). */
  canDownload: boolean;
}

const state = (v: unknown): CertificateState => {
  if (!(CERTIFICATE_STATES as readonly unknown[]).includes(v)) {
    throw new Error("Certificate: unknown state");
  }
  return v as CertificateState;
};
const maybeDate = (v: Date | string | null) => (v === null ? null : date(v));

interface RegisterRow extends Record<string, unknown> {
  certificate_id: string;
  enrollment_id: string;
  certificate_number: string;
  certificate_title: string;
  holder_name: string | null;
  program_id: string;
  program_name: string;
  issued_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  state: string;
  expiry_window: number | string | null;
  days_remaining: number | string | null;
  total_count: number | string;
}

/** Maps one register row (pure; exported for tests). */
export function toRegisterItem(r: RegisterRow): RegisterItem {
  return {
    id: r.certificate_id,
    enrollmentId: r.enrollment_id,
    number: r.certificate_number,
    title: r.certificate_title,
    holderName: r.holder_name ?? "",
    programId: r.program_id,
    programName: r.program_name,
    issuedAt: date(r.issued_at),
    expiresAt: maybeDate(r.expires_at),
    revokedAt: maybeDate(r.revoked_at),
    state: state(r.state),
    expiryWindow: toExpiryWindow(r.expiry_window),
    daysRemaining: toDays(r.days_remaining),
  };
}

interface DetailRow extends Record<string, unknown> {
  certificate_id: string;
  enrollment_id: string;
  certificate_number: string;
  certificate_title: string;
  holder_name: string | null;
  program_id: string;
  program_name: string;
  issued_at: Date | string;
  expires_at: Date | string | null;
  state: string;
  expiry_window: number | string | null;
  days_remaining: number | string | null;
  requirement_count: number | string | null;
  revoked_at: Date | string | null;
  revoked_by_name: string | null;
  revocation_reason: string | null;
  document_created_at: Date | string | null;
}

interface HistoryRow extends Record<string, unknown> {
  occurred_at: Date | string;
  action: string;
  actor_name: string | null;
}

/** Maps the detail and history rows (pure; exported for tests). No detail row -> null. */
export function toCertificateDetail(
  rows: readonly DetailRow[],
  history: readonly HistoryRow[],
): CertificateDetail | null {
  const [r] = rows;
  if (!r) return null;
  const revokedAt = maybeDate(r.revoked_at);
  return {
    id: r.certificate_id,
    enrollmentId: r.enrollment_id,
    number: r.certificate_number,
    title: r.certificate_title,
    holderName: r.holder_name ?? "",
    programId: r.program_id,
    programName: r.program_name,
    issuedAt: date(r.issued_at),
    expiresAt: maybeDate(r.expires_at),
    state: state(r.state),
    expiryWindow: toExpiryWindow(r.expiry_window),
    daysRemaining: toDays(r.days_remaining),
    requirementCount: toDays(r.requirement_count) ?? 0,
    revocation: revokedAt
      ? { revokedAt, revokedByName: r.revoked_by_name, reason: r.revocation_reason ?? "" }
      : null,
    documentCreatedAt: maybeDate(r.document_created_at),
    history: history.map((h) => ({
      at: date(h.occurred_at),
      action: h.action,
      actorName: h.actor_name,
    })),
  };
}

interface MyRow extends Record<string, unknown> {
  certificate_id: string;
  certificate_number: string;
  certificate_title: string;
  program_name: string;
  issued_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  state: string;
  expiry_window: number | string | null;
  days_remaining: number | string | null;
  can_download: boolean;
}

/** Maps one row of app.my_certificates (pure; exported for tests). */
export function toMyCertificate(r: MyRow): MyCertificate {
  return {
    id: r.certificate_id,
    number: r.certificate_number,
    title: r.certificate_title,
    programName: r.program_name,
    issuedAt: date(r.issued_at),
    expiresAt: maybeDate(r.expires_at),
    revokedAt: maybeDate(r.revoked_at),
    state: state(r.state),
    expiryWindow: toExpiryWindow(r.expiry_window),
    daysRemaining: toDays(r.days_remaining),
    canDownload: r.can_download === true,
  };
}

// ------------------------------------------------------------------------------- errors

export const CERTIFICATES_UNAVAILABLE =
  "Certificates are temporarily unavailable. Please try again in a moment.";
export const REGISTER_FORBIDDEN =
  "Only coordinators, admins and owners can view the certificate register.";

/** Connection-level failures (database down, restarting, overloaded): "try again later". */
const UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "53300", // too_many_connections
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
]);

/** Whether an error means "the database cannot be reached right now" (pure; for tests). */
export function isTemporarilyUnavailable(error: unknown): boolean {
  for (let e = error, depth = 0; e && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && UNAVAILABLE_CODES.has(code)) return true;
    if (
      /Connection terminated|timeout exceeded when trying to connect/i.test(
        String((e as Error).message),
      )
    ) {
      return true;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** The input checks the functions repeat (they cannot normally be reached: Zod checks first). */
const INPUT_MESSAGES: Record<string, string> = {
  "Unknown certificate filter": "Unknown status.",
  "Unknown certificate sort": "Unknown sort order.",
  "Invalid page": "Invalid page.",
  "Invalid date range": "The date range ends before it starts.",
  "Search text is too long": "The search text is too long.",
};

/** Any failure -> a safe AppError (pure; exported for tests). */
export function registerErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isTemporarilyUnavailable(error)) {
    return new UnavailableError(CERTIFICATES_UNAVAILABLE, { cause: error });
  }
  const db = databaseError(error);
  if (db?.code === "22023" && db.rawMessage && INPUT_MESSAGES[db.rawMessage]) {
    return new ValidationError(INPUT_MESSAGES[db.rawMessage], { cause: error });
  }
  if (db?.code === "42501") return new ForbiddenError(REGISTER_FORBIDDEN, { cause: error });
  return fromDatabaseError(error) ?? new InternalError(undefined, { cause: error });
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw registerErrorFor(error);
  }
}

// ------------------------------------------------------------------------------- loaders

/**
 * One page of the staff register (owner/admin/coordinator), filtered, sorted and paged in
 * PostgreSQL. With `summary`, the organization-wide counts come from the same snapshot.
 */
export async function getCertificateRegister(
  actor: Actor,
  query: RegisterQuery,
  { summary = false }: { summary?: boolean } = {},
): Promise<RegisterPage> {
  if (!hasPermission(actor.role, "certificates:issue"))
    throw new ForbiddenError(REGISTER_FORBIDDEN);
  const parsed = registerQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? "Please check the filters.");
  }
  const q = parsed.data;
  const offset = (q.page - 1) * q.pageSize;
  return guarded(() =>
    withDbContext(
      dbContext(actor),
      async (tx) => {
        const counts = summary
          ? toExpirySummary(
              (
                await tx.execute<Parameters<typeof toExpirySummary>[0][number]>(
                  sql`SELECT * FROM app.certificate_expiry_summary(${actor.org.id}::uuid)`,
                )
              ).rows,
            )
          : null;
        const list = await tx.execute<RegisterRow>(
          sql`SELECT * FROM app.certificate_register(${actor.org.id}::uuid, ${q.status},
                ${q.program ?? null}::uuid, ${q.learner ?? null}::text, ${q.number ?? null}::text,
                ${q.issuedFrom ?? null}::date, ${q.issuedTo ?? null}::date,
                ${q.expiresFrom ?? null}::date, ${q.expiresTo ?? null}::date, ${q.sort},
                ${q.pageSize}::integer, ${offset}::integer)`,
        );
        const total = list.rows.length > 0 ? (toDays(list.rows[0].total_count) ?? 0) : 0;
        return {
          items: list.rows.map(toRegisterItem),
          query: q,
          total,
          hasNext: offset + list.rows.length < total,
          hasPrevious: q.page > 1,
          summary: counts,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    ),
  );
}

/**
 * One certificate for staff (owner/admin/coordinator): details, revocation (with the reason)
 * and history. null = not found in this organization (another organization's certificate looks
 * exactly the same).
 */
export async function getCertificateDetail(
  actor: Actor,
  certificateId: string,
): Promise<CertificateDetail | null> {
  if (!hasPermission(actor.role, "certificates:issue"))
    throw new ForbiddenError(REGISTER_FORBIDDEN);
  if (!idParam.safeParse(certificateId).success) return null;
  return guarded(() =>
    withDbContext(
      dbContext(actor),
      async (tx) => {
        const detail = await tx.execute<DetailRow>(
          sql`SELECT * FROM app.certificate_detail(${actor.org.id}::uuid, ${certificateId}::uuid)`,
        );
        if (detail.rows.length === 0) return null;
        const history = await tx.execute<HistoryRow>(
          sql`SELECT * FROM app.certificate_history(${actor.org.id}::uuid, ${certificateId}::uuid)`,
        );
        return toCertificateDetail(detail.rows, history.rows);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    ),
  );
}

/**
 * The signed-in member's OWN certificates in this organization, newest first (records:view-own -
 * learners). Never another learner's: the database selects by the session user.
 */
export async function listMyOrgCertificates(actor: Actor): Promise<MyCertificate[]> {
  if (!hasPermission(actor.role, "records:view-own")) {
    throw new ForbiddenError("Only learners have their own certificates.");
  }
  return guarded(() =>
    withDbContext(
      dbContext(actor),
      async (tx) => {
        const result = await tx.execute<MyRow>(
          sql`SELECT * FROM app.my_certificates(${actor.org.id}::uuid)`,
        );
        return result.rows.map(toMyCertificate);
      },
      { accessMode: "read only" },
    ),
  );
}
