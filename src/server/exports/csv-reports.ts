import "server-only";
import type { SQL } from "drizzle-orm";
import type { z } from "zod";
import { CSV_CONTENT_TYPE, CsvBuilder, type CsvValue } from "@/lib/report-exports/csv";
import { EXPORT_LIMITS } from "@/lib/report-exports/model";
import { ExportBuildError, type BuiltFile } from "@/lib/report-exports/worker";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import type { MemberRole } from "@/server/db/schema";
import { ValidationError } from "@/server/errors";
import { dbContext, type OrgActor } from "@/server/training/common";
import {
  REPORT_SQL,
  certificateQuerySchema,
  cohortQuerySchema,
  completionQuerySchema,
  hoursEntryQuerySchema,
  hoursSummaryQuerySchema,
  learnerQuerySchema,
  toCount,
} from "@/server/training/reports";

/**
 * CSV exports of the five staff reports (Stage 12.5, design §5, §10, §19).
 *
 * The data comes from the SAME trusted functions and the SAME SQL as the dashboard and the API
 * (REPORT_SQL in src/server/training/reports.ts) - this module only turns rows into CSV cells.
 * It reads page by page (100 rows per call, the functions' maximum) inside ONE read-only
 * REPEATABLE READ transaction, so every page comes from the same snapshot, with the REQUESTER's
 * database context: the functions check the requester's CURRENT role again on every call.
 *
 * Columns follow design §5 for staff (owner/admin/coordinator): names in snake_case, dates as
 * YYYY-MM-DD (UTC), times as ISO 8601 UTC, no internal ids, no codes, no notes, no keys. A
 * learner who is no longer a member is "(former member)" (as on the dashboard).
 */

export const CSV_REPORT_TYPES = [
  "completion",
  "cohorts",
  "learners",
  "hours_summary",
  "hours_entries",
  "certificates",
] as const;
export type CsvReportType = (typeof CSV_REPORT_TYPES)[number];

export function isCsvReportType(v: unknown): v is CsvReportType {
  return typeof v === "string" && (CSV_REPORT_TYPES as readonly string[]).includes(v);
}

type Row = Record<string, unknown>;
/** One row of a report function, as the database returned it. */
export type ReportRow = Row;
export type ReportActor = OrgActor & { role: MemberRole };
type Actor = ReportActor;

/** Rows per database call - the report functions' maximum page size (drizzle/0035). */
export const CSV_READ_PAGE_SIZE = 100;

export const FORMER_MEMBER = "(former member)";

const num = (v: unknown): number | null => (v === null || v === undefined ? null : toCount(v));
const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const day = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new Error("CSV: dates must be selected as text");
  }
  return v;
};
const instant = (v: unknown): Date | null =>
  v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v));
const person = (v: unknown): string => (v === null || v === undefined ? FORMER_MEMBER : String(v));

interface Column {
  heading: string;
  value: (r: Row) => CsvValue;
}
const col = (heading: string, value: (r: Row) => CsvValue): Column => ({ heading, value });

interface Definition {
  schema: z.ZodType;
  /** One call: the completion report (summary + programs). Otherwise paged. */
  paged: boolean;
  sql: (orgId: string, q: never) => SQL;
  columns: readonly Column[];
  /**
   * True when the database must evaluate EVERY enrollment in scope on each call (learner report
   * with an eligibility/assessment/certificate filter or the eligibility sort, drizzle/0035) -
   * such exports always run in the background (approved 2026-12-07).
   */
  slowPaging?: (q: Record<string, unknown>) => boolean;
}

const learnerColumns = [
  col("learner_name", (r) => person(r.learner_name)),
  col("learner_email", (r) => text(r.learner_email)),
  col("program_name", (r) => text(r.program_name)),
  col("cohort_name", (r) => text(r.cohort_name)),
];

export const CSV_REPORTS: Record<CsvReportType, Definition> = {
  completion: {
    schema: completionQuerySchema,
    paged: false,
    sql: REPORT_SQL.completion as Definition["sql"],
    columns: [
      col("organization_name", (r) => text(r.organization_name)),
      col("program_name", (r) => (r.row_kind === "program" ? text(r.program_name) : null)),
      col("program_status", (r) => (r.row_kind === "program" ? text(r.program_status) : null)),
      col("total_learners", (r) => num(r.total_learners)),
      col("total_enrollments", (r) => num(r.total_enrollments)),
      col("active_enrollments", (r) => num(r.active_enrollments)),
      col("completed_enrollments", (r) => num(r.completed_enrollments)),
      col("withdrawn_enrollments", (r) => num(r.withdrawn_enrollments)),
      col("eligible_enrollments", (r) => num(r.eligible_enrollments)),
      col("eligible_learners", (r) => num(r.eligible_learners)),
      col("certificate_holders", (r) => num(r.certificate_holders)),
      col("certificates_valid", (r) => num(r.certificates_valid)),
      col("certificates_expired", (r) => num(r.certificates_expired)),
      col("certificates_revoked", (r) => num(r.certificates_revoked)),
      col("completion_percent", (r) => num(r.completion_percent)),
      col("generated_at", (r) => instant(r.generated_at)),
    ],
  },
  cohorts: {
    schema: cohortQuerySchema,
    paged: true,
    sql: REPORT_SQL.cohorts as Definition["sql"],
    columns: [
      col("cohort_name", (r) => text(r.cohort_name)),
      col("cohort_status", (r) => text(r.cohort_status)),
      col("start_date", (r) => day(r.start_date)),
      col("end_date", (r) => day(r.end_date)),
      col("program_name", (r) => text(r.program_name)),
      col("total_learners", (r) => num(r.total_learners)),
      col("active_learners", (r) => num(r.active_learners)),
      col("completed_learners", (r) => num(r.completed_learners)),
      col("withdrawn_learners", (r) => num(r.withdrawn_learners)),
      col("requirements_total", (r) => num(r.requirements_total)),
      col("avg_requirements_met", (r) => num(r.avg_requirements_met)),
      col("approved_minutes_total", (r) => num(r.approved_minutes_total)),
      col("assessments_required", (r) => num(r.assessments_required)),
      col("assessment_passes", (r) => num(r.assessment_passes)),
      col("eligible_learners", (r) => num(r.eligible_learners)),
      col("certificates_valid", (r) => num(r.certificates_valid)),
      col("certificates_expired", (r) => num(r.certificates_expired)),
      col("certificates_revoked", (r) => num(r.certificates_revoked)),
    ],
  },
  learners: {
    schema: learnerQuerySchema,
    paged: true,
    sql: REPORT_SQL.learners as Definition["sql"],
    slowPaging: (q) =>
      q.assessmentStatus !== "all" ||
      q.eligibility !== "all" ||
      q.certificateStatus !== "all" ||
      q.sort === "eligibility_asc",
    columns: [
      ...learnerColumns,
      col("enrollment_status", (r) => text(r.enrollment_status)),
      col("enrolled_on", (r) => day(r.enrolled_on)),
      col("completed_on", (r) => day(r.completed_on)),
      col("withdrawn_on", (r) => day(r.withdrawn_on)),
      col("withdrawal_reason", (r) => text(r.withdrawal_reason)),
      col("required_minutes", (r) => num(r.required_minutes)),
      col("approved_minutes", (r) => num(r.approved_minutes)),
      col("pending_minutes", (r) => num(r.pending_minutes)),
      col("requirements_met", (r) => num(r.requirements_met)),
      col("requirements_total", (r) => num(r.requirements_total)),
      col("assessments_passed", (r) => num(r.assessments_passed)),
      col("assessments_required", (r) => num(r.assessments_required)),
      col("assessment_status", (r) => text(r.assessment_status)),
      col("eligibility_status", (r) => text(r.eligibility_status)),
      col("certificate_number", (r) => text(r.certificate_number)),
      col("certificate_status", (r) => text(r.certificate_status ?? "none")),
      col("certificate_expires_on", (r) => day(r.certificate_expires_on)),
    ],
  },
  hours_summary: {
    schema: hoursSummaryQuerySchema,
    paged: true,
    sql: REPORT_SQL.hoursSummary as Definition["sql"],
    columns: [
      ...learnerColumns,
      col("category", (r) => text(r.category)),
      col("submitted_minutes", (r) => num(r.submitted_minutes)),
      col("approved_minutes", (r) => num(r.approved_minutes)),
      col("pending_minutes", (r) => num(r.pending_minutes)),
      col("rejected_minutes", (r) => num(r.rejected_minutes)),
      col("revoked_minutes", (r) => num(r.revoked_minutes)),
    ],
  },
  hours_entries: {
    schema: hoursEntryQuerySchema,
    paged: true,
    sql: REPORT_SQL.hoursEntries as Definition["sql"],
    columns: [
      ...learnerColumns,
      col("activity_date", (r) => day(r.activity_date)),
      col("category", (r) => text(r.category)),
      col("minutes", (r) => num(r.minutes)),
      col("status", (r) => text(r.status)),
      col("submitted_at", (r) => instant(r.submitted_at)),
      col("reviewed_at", (r) => instant(r.reviewed_at)),
      // Reviewed, but the reviewer is no longer a member -> "(former member)" (design §5D).
      col("reviewer_name", (r) =>
        r.reviewer_name != null
          ? String(r.reviewer_name)
          : r.reviewed_at != null
            ? FORMER_MEMBER
            : null,
      ),
      col("revoked_at", (r) => instant(r.revoked_at)),
    ],
  },
  certificates: {
    schema: certificateQuerySchema,
    paged: true,
    sql: REPORT_SQL.certificates as Definition["sql"],
    columns: [
      col("certificate_number", (r) => text(r.certificate_number)),
      col("learner_name", (r) => person(r.learner_name)),
      col("learner_email", (r) => text(r.learner_email)),
      col("program_name", (r) => text(r.program_name)),
      col("certificate_title", (r) => text(r.certificate_title)),
      col("issued_on", (r) => day(r.issued_on)),
      col("expires_on", (r) => day(r.expires_on)),
      col("days_remaining", (r) => num(r.days_remaining)),
      col("status", (r) => text(r.status)),
      col("revoked_on", (r) => day(r.revoked_on)),
    ],
  },
};

export const csvHeadings = (type: CsvReportType) => CSV_REPORTS[type].columns.map((c) => c.heading);

/** One CSV line's values for a database row (pure; exported for tests). */
export const csvValues = (type: CsvReportType, row: Row): CsvValue[] =>
  CSV_REPORTS[type].columns.map((c) => c.value(row));

// ---------------------------------------------------------------------------- parameters

/**
 * The validated filters of an export, as stored on the export row: the report's strict query
 * without `page` / `pageSize` (an export is always the whole result), without empty values.
 * Throws ValidationError for anything the dashboard/API would refuse.
 */
export function exportParameters(
  type: CsvReportType,
  query: Record<string, unknown>,
): Record<string, string> {
  const rest = { ...query };
  delete rest.page;
  delete rest.pageSize;
  const parsed = CSV_REPORTS[type].schema.safeParse(rest);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? "Please check the filters.");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.data as Record<string, unknown>)) {
    if (k === "page" || k === "pageSize" || v === undefined || v === null) continue;
    out[k] = String(v);
  }
  return out;
}

/** The query a stored export runs with (re-validated; never trusted as-is). */
function queryFor(type: CsvReportType, parameters: Record<string, unknown>, page: number) {
  const def = CSV_REPORTS[type];
  const input = def.paged
    ? { ...parameters, page, pageSize: CSV_READ_PAGE_SIZE }
    : { ...parameters };
  const parsed = def.schema.safeParse(input);
  // Stored parameters were validated when requested; failing now means they were tampered with.
  if (!parsed.success) throw new ExportBuildError("internal");
  return parsed.data as Record<string, unknown>;
}

/** True when this export must run in the background whatever its size (see `slowPaging`). */
export function needsBackground(type: CsvReportType, parameters: Record<string, string>): boolean {
  const def = CSV_REPORTS[type];
  return def.slowPaging ? def.slowPaging(queryFor(type, parameters, 1)) : false;
}

const READ_OPTIONS = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

function requireStaff(actor: Actor) {
  // The database checks again on every call; this avoids starting work for a lost role.
  if (!hasPermission(actor.role, "reports:view")) throw new ExportBuildError("permission_lost");
}

/**
 * The number of rows the CSV would have: the database's own count (`total_count`, or the
 * completion report's rows) from ONE call with the first page. Used to choose sync/background.
 */
export async function countCsvRows(
  actor: Actor,
  type: CsvReportType,
  parameters: Record<string, string>,
): Promise<number> {
  requireStaff(actor);
  const def = CSV_REPORTS[type];
  const q = queryFor(type, parameters, 1);
  const rows = await withDbContext(
    dbContext(actor),
    async (tx) => (await tx.execute<Row>(def.sql(actor.org.id, q as never))).rows,
    READ_OPTIONS,
  );
  if (!def.paged) return rows.length;
  return rows.length > 0 ? toCount(rows[0].total_count) : 0;
}

/** The transaction a report file is read in (also used by the PDF builder for its names). */
export type ReportReadTx = Parameters<Parameters<typeof withDbContext>[1]>[0];

export interface ReportReadHandlers {
  /** Called once, in the read transaction, before the first row (e.g. to read names). */
  start?: (tx: ReportReadTx, total: number | null) => Promise<void>;
  /** Called for every row, in the report's order (completion: summary row first). */
  row: (row: Row) => void;
}

/**
 * Reads EVERY row of a staff report as `actor` (the requester) - shared by the CSV (12.5) and
 * PDF (12.7) builders, so both files hold exactly the dashboard's rows. ONE read-only REPEATABLE
 * READ transaction; pages of 100 (the functions' maximum); more than 100,000 rows is refused from
 * the first page's count, before any row is handed out. `signal` (the worker's lease / time
 * limit) stops between pages with `timeout`. A handler may throw (e.g. a size limit) to stop.
 */
export async function readReportRows(
  actor: Actor,
  type: CsvReportType,
  parameters: Record<string, unknown>,
  handlers: ReportReadHandlers,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  requireStaff(actor);
  const def = CSV_REPORTS[type];

  await withDbContext(
    dbContext(actor),
    async (tx) => {
      for (let page = 1; ; page++) {
        if (options.signal?.aborted) throw new ExportBuildError("timeout");
        const q = queryFor(type, parameters, page);
        const rows = (await tx.execute<Row>(def.sql(actor.org.id, q as never))).rows;
        if (!def.paged) {
          // Summary row first, then one row per program (as the dashboard).
          const ordered = [
            ...rows.filter((r) => r.row_kind === "summary"),
            ...rows.filter((r) => r.row_kind === "program"),
          ];
          await handlers.start?.(tx, ordered.length);
          for (const r of ordered) handlers.row(r);
          return;
        }
        if (page === 1) {
          const total = rows.length > 0 ? toCount(rows[0].total_count) : 0;
          if (total > EXPORT_LIMITS.backgroundMaxRows) throw new ExportBuildError("too_many_rows");
          await handlers.start?.(tx, total);
        }
        for (const r of rows) handlers.row(r);
        if (rows.length < CSV_READ_PAGE_SIZE) return;
      }
    },
    READ_OPTIONS,
  );
}

/**
 * Builds the whole CSV as `actor` (the requester). Rows and bytes are checked while building;
 * more than 100,000 rows is refused from the first page's count, before anything is built.
 * `signal` (the worker's lease / time limit) stops between pages with `timeout`.
 */
export async function buildCsvExport(
  actor: Actor,
  type: CsvReportType,
  parameters: Record<string, unknown>,
  options: { signal?: AbortSignal } = {},
): Promise<BuiltFile> {
  const csv = new CsvBuilder(csvHeadings(type));
  await readReportRows(
    actor,
    type,
    parameters,
    { row: (r) => csv.addRow(csvValues(type, r)) },
    options,
  );
  return { bytes: csv.toBytes(), rowCount: csv.rowCount, contentType: CSV_CONTENT_TYPE };
}

/**
 * The download's file name (design §9): no learner name, no email, no ids, no certificate number.
 * `.csv` or `.pdf` (Stage 12.7); evidence packs `.zip` (Stage 12.8:
 * credentialtrack-evidence-pack-<organization>-<date>.zip). Pure; exported for tests.
 */
export function exportFileName(
  type: CsvReportType | "evidence_pack",
  orgSlug: string,
  completedAt: Date,
  extension: "csv" | "pdf" | "zip",
): string {
  const slug =
    orgSlug
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "")
      .slice(0, 60) || "organization";
  const report = type.replace(/_/g, "-");
  return `credentialtrack-${report}-${slug}-${completedAt.toISOString().slice(0, 10)}.${extension}`;
}

export const csvFileName = (type: CsvReportType, orgSlug: string, completedAt: Date): string =>
  exportFileName(type, orgSlug, completedAt, "csv");
