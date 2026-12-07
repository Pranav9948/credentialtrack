import "server-only";
import { sql, type SQL } from "drizzle-orm";
import {
  FAILURE_MESSAGES,
  REPORT_EXPORT_FAILURE_CODES,
  REPORT_EXPORT_FORMATS,
  REPORT_EXPORT_SCOPES,
  REPORT_EXPORT_STATUSES,
  REPORT_EXPORT_TYPES,
  type ReportExportFailureCode,
  type ReportExportFormat,
  type ReportExportScope,
  type ReportExportStatus,
  type ReportExportType,
} from "@/lib/report-exports/model";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import {
  AppError,
  ForbiddenError,
  InternalError,
  UnavailableError,
  databaseError,
  fromDatabaseError,
} from "@/server/errors";
import type { MemberRole } from "@/server/db/schema";
import { isTemporarilyUnavailable } from "@/server/training/certificate-register";
import { dbContext, type OrgActor } from "@/server/training/common";

/**
 * "My exports" (Stage 12.6): the signed-in user's own export history and - for owners and
 * admins - the organization's export METADATA (design §7, R2). Read-only; one trusted function
 * call each (app.my_report_exports, app.org_report_exports). Never storage keys, filters or
 * report data. Downloads are Stage 12.9; files are created from Stage 12.5.
 */

type Actor = OrgActor & { role: MemberRole };
type Row = Record<string, unknown>;

export const EXPORTS_PAGE_SIZE = 20;
export const EXPORTS_UNAVAILABLE =
  "Exports are temporarily unavailable. Please try again in a moment.";
export const EXPORTS_FORBIDDEN = "Only coordinators, admins and owners can export reports.";

/** Owners and admins see every export's metadata (not coordinators - design §7). */
export function canSeeOrganizationExports(role: MemberRole): boolean {
  return role === "owner" || role === "admin";
}

export interface MyExportItem {
  exportId: string;
  scope: ReportExportScope;
  reportType: ReportExportType;
  format: ReportExportFormat;
  status: ReportExportStatus;
  attempts: number;
  maxAttempts: number;
  failureCode: ReportExportFailureCode | null;
  /** Plain-English reason for a failure (never an internal message). */
  failureMessage: string | null;
  rowCount: number | null;
  sizeBytes: number | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  expiresAt: Date | null;
  nextAttemptAt: Date | null;
  /** Ready, not expired, and the requester still has access (the download is Stage 12.9). */
  downloadable: boolean;
}

export interface OrgExportItem {
  exportId: string;
  requestedByName: string | null;
  requestedByMe: boolean;
  scope: ReportExportScope;
  reportType: ReportExportType;
  format: ReportExportFormat;
  status: ReportExportStatus;
  failureCode: ReportExportFailureCode | null;
  rowCount: number | null;
  sizeBytes: number | null;
  createdAt: Date;
  completedAt: Date | null;
  expiresAt: Date | null;
}

export interface ExportPage<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  hasNext: boolean;
  hasPrevious: boolean;
}

/** A page number from a URL (anything invalid -> 1; at most the database's offset limit). */
export function parseExportsPage(value: unknown): number {
  const n = typeof value === "string" && /^[0-9]{1,6}$/.test(value) ? Number(value) : 1;
  return Math.min(Math.max(n, 1), Math.floor(100_000 / EXPORTS_PAGE_SIZE) + 1);
}

/** Any failure -> a safe AppError (pure; exported for tests). */
export function exportsErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isTemporarilyUnavailable(error)) {
    return new UnavailableError(EXPORTS_UNAVAILABLE, { cause: error });
  }
  if (databaseError(error)?.code === "42501") {
    return new ForbiddenError(EXPORTS_FORBIDDEN, { cause: error });
  }
  return fromDatabaseError(error) ?? new InternalError(undefined, { cause: error });
}

// ------------------------------------------------------------------------------- mapping

const oneOf = <T extends string>(values: readonly T[], v: unknown): T => {
  if (typeof v !== "string" || !values.includes(v as T)) throw new Error("Unexpected result");
  return v as T;
};
const date = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string | Date));
const count = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const failure = (v: unknown) =>
  v === null || v === undefined ? null : oneOf(REPORT_EXPORT_FAILURE_CODES, v);

export function toMyExportItem(r: Row): MyExportItem {
  const failureCode = failure(r.failure_code);
  return {
    exportId: String(r.export_id),
    scope: oneOf(REPORT_EXPORT_SCOPES, r.scope),
    reportType: oneOf(REPORT_EXPORT_TYPES, r.report_type),
    format: oneOf(REPORT_EXPORT_FORMATS, r.format),
    status: oneOf(REPORT_EXPORT_STATUSES, r.status),
    attempts: Number(r.attempts),
    maxAttempts: Number(r.max_attempts),
    failureCode,
    failureMessage: failureCode ? FAILURE_MESSAGES[failureCode] : null,
    rowCount: count(r.row_count),
    sizeBytes: count(r.size_bytes),
    createdAt: new Date(r.created_at as string | Date),
    startedAt: date(r.started_at),
    completedAt: date(r.completed_at),
    expiresAt: date(r.expires_at),
    nextAttemptAt: date(r.next_attempt_at),
    downloadable: r.downloadable === true,
  };
}

export function toOrgExportItem(r: Row): OrgExportItem {
  return {
    exportId: String(r.export_id),
    requestedByName: r.requested_by_name === null ? null : String(r.requested_by_name),
    requestedByMe: r.requested_by_me === true,
    scope: oneOf(REPORT_EXPORT_SCOPES, r.scope),
    reportType: oneOf(REPORT_EXPORT_TYPES, r.report_type),
    format: oneOf(REPORT_EXPORT_FORMATS, r.format),
    status: oneOf(REPORT_EXPORT_STATUSES, r.status),
    failureCode: failure(r.failure_code),
    rowCount: count(r.row_count),
    sizeBytes: count(r.size_bytes),
    createdAt: new Date(r.created_at as string | Date),
    completedAt: date(r.completed_at),
    expiresAt: date(r.expires_at),
  };
}

// ------------------------------------------------------------------------------- loaders

async function readPage<T>(actor: Actor, query: SQL, page: number, map: (r: Row) => T) {
  let rows: Row[];
  try {
    rows = await withDbContext(
      dbContext(actor),
      async (tx) => (await tx.execute<Row>(query)).rows,
      { accessMode: "read only" },
    );
  } catch (error) {
    throw exportsErrorFor(error);
  }
  const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
  const offset = (page - 1) * EXPORTS_PAGE_SIZE;
  return {
    items: rows.map(map),
    page,
    pageSize: EXPORTS_PAGE_SIZE,
    total,
    hasNext: offset + rows.length < total,
    hasPrevious: page > 1,
  } satisfies ExportPage<T>;
}

/** The caller's own exports (staff with reports:view on the staff exports page). */
export async function listMyExports(actor: Actor, page = 1): Promise<ExportPage<MyExportItem>> {
  if (!hasPermission(actor.role, "reports:view")) throw new ForbiddenError(EXPORTS_FORBIDDEN);
  const p = parseExportsPage(String(page));
  return readPage(
    actor,
    sql`SELECT * FROM app.my_report_exports(${actor.org.id}::uuid, ${EXPORTS_PAGE_SIZE}::integer,
                                            ${(p - 1) * EXPORTS_PAGE_SIZE}::integer)`,
    p,
    toMyExportItem,
  );
}

/**
 * Stage 12.8: a LEARNER's own exports (their evidence packs), for My Report. The same trusted
 * function as above (app.my_report_exports - selected by the session user, metadata only).
 */
export async function listMyLearnerExports(
  actor: Actor,
  page = 1,
): Promise<ExportPage<MyExportItem>> {
  if (!hasPermission(actor.role, "records:view-own")) {
    throw new ForbiddenError("Only learners have their own evidence packs.");
  }
  const p = parseExportsPage(String(page));
  return readPage(
    actor,
    sql`SELECT * FROM app.my_report_exports(${actor.org.id}::uuid, ${EXPORTS_PAGE_SIZE}::integer,
                                            ${(p - 1) * EXPORTS_PAGE_SIZE}::integer)`,
    p,
    toMyExportItem,
  );
}

/** Every export of the organization, metadata only (owners and admins). */
export async function listOrganizationExports(
  actor: Actor,
  page = 1,
): Promise<ExportPage<OrgExportItem>> {
  if (!canSeeOrganizationExports(actor.role)) {
    throw new ForbiddenError("Only owners and admins can see all exports.");
  }
  const p = parseExportsPage(String(page));
  return readPage(
    actor,
    sql`SELECT * FROM app.org_report_exports(${actor.org.id}::uuid, ${EXPORTS_PAGE_SIZE}::integer,
                                             ${(p - 1) * EXPORTS_PAGE_SIZE}::integer)`,
    p,
    toOrgExportItem,
  );
}
