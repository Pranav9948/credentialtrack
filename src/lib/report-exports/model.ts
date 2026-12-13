/**
 * Report exports (Stage 12.6): the shared vocabulary and limits of the single export pipeline
 * (design §10, §11, §13, §22). Used by the database schema, the app, the local worker and the
 * Lambda worker - so it has NO imports (no Next.js, no `server-only`, no database client).
 *
 * The database (drizzle/0036_report_exports.sql) enforces the same numbers; these constants are
 * for the code that runs BEFORE it (choosing sync/background, checking a built file) and for
 * display. Change both together.
 */

export const REPORT_EXPORT_SCOPES = ["organization", "own"] as const;
export type ReportExportScope = (typeof REPORT_EXPORT_SCOPES)[number];

export const REPORT_EXPORT_TYPES = [
  "completion",
  "cohorts",
  "learners",
  "hours_summary",
  "hours_entries",
  "certificates",
  "my_report",
  "evidence_pack",
] as const;
export type ReportExportType = (typeof REPORT_EXPORT_TYPES)[number];

export const REPORT_EXPORT_FORMATS = ["csv", "pdf", "zip"] as const;
export type ReportExportFormat = (typeof REPORT_EXPORT_FORMATS)[number];

export const REPORT_EXPORT_STATUSES = ["queued", "running", "ready", "failed", "expired"] as const;
export type ReportExportStatus = (typeof REPORT_EXPORT_STATUSES)[number];

/** Safe failure codes (never an error message). Same list as the table check. */
export const REPORT_EXPORT_FAILURE_CODES = [
  "too_many_rows",
  "too_large",
  "permission_lost",
  "storage_unavailable",
  "database_unavailable",
  "storage_limit",
  "timeout",
  "unsupported",
  "stale",
  "internal",
] as const;
export type ReportExportFailureCode = (typeof REPORT_EXPORT_FAILURE_CODES)[number];

/** Codes a WORKER may report (stale and storage_limit are decided by the database itself). */
export const WORKER_FAILURE_CODES = [
  "too_many_rows",
  "too_large",
  "permission_lost",
  "storage_unavailable",
  "database_unavailable",
  "timeout",
  "unsupported",
  "internal",
] as const satisfies readonly ReportExportFailureCode[];
export type WorkerFailureCode = (typeof WORKER_FAILURE_CODES)[number];

/** Temporary failures: retried while attempts remain (the database decides). */
export const RETRYABLE_FAILURE_CODES: readonly WorkerFailureCode[] = [
  "storage_unavailable",
  "database_unavailable",
];

const MB = 1024 * 1024;

/** Design §10 / §11 / §13 (R11, R5) and the approved retry delays (Stage 12.6). */
export const EXPORT_LIMITS = {
  /** A CSV with at most this many rows is built during the request (Stage 12.5). */
  syncMaxRows: 2_000,
  /** No export may have more rows (also the report functions' maximum offset). */
  backgroundMaxRows: 100_000,
  /** Largest file per format. */
  maxBytes: { csv: 25 * MB, pdf: 10 * MB, zip: 25 * MB } as Readonly<
    Record<ReportExportFormat, number>
  >,
  /** Active (queued + running) exports. */
  activePerUser: 2,
  activePerOrganization: 5,
  /** Stored export files (ready, or expired and not deleted yet) per organization. */
  storageBytesPerOrganization: 500 * MB,
  /** A file is kept this long after completion. */
  retentionDays: 7,
  /** A claim not finished within this time may be taken over by another worker. */
  leaseMs: 10 * 60_000,
  maxAttempts: 3,
  /** Wait before attempt 2 and attempt 3 after a temporary failure. */
  retryDelaysMs: [60_000, 5 * 60_000] as readonly number[],
  /** A queued export not started within this time fails as "stale". */
  staleQueuedMs: 24 * 60 * 60_000,
} as const;

export type ExportMode =
  { mode: "sync" } | { mode: "background" } | { mode: "refused"; code: "too_many_rows" };

/**
 * How an export of `totalRows` rows (the report function's authoritative total) is built:
 * small CSVs during the request, everything else in the background, and nothing above the
 * maximum (refused - never truncated).
 */
export function exportMode(format: ReportExportFormat, totalRows: number): ExportMode {
  if (!Number.isSafeInteger(totalRows) || totalRows < 0) {
    throw new RangeError("totalRows must be a non-negative integer");
  }
  if (totalRows > EXPORT_LIMITS.backgroundMaxRows)
    return { mode: "refused", code: "too_many_rows" };
  if (format === "csv" && totalRows <= EXPORT_LIMITS.syncMaxRows) return { mode: "sync" };
  return { mode: "background" };
}

/** Plain-English text for a failure code (shown to the requester; no details). */
export const FAILURE_MESSAGES: Readonly<Record<ReportExportFailureCode, string>> = {
  too_many_rows: "The report has too many rows to export. Narrow the filters and try again.",
  too_large: "The file would be too large. Narrow the filters and try again.",
  permission_lost: "You no longer have access to this report.",
  storage_unavailable: "File storage was unavailable. Please try again later.",
  database_unavailable: "The database was unavailable. Please try again later.",
  storage_limit: "Your organization's export storage is full. Try again when older exports expire.",
  timeout: "The export took too long. Narrow the filters and try again.",
  unsupported: "This export type is not available yet.",
  stale: "The export was not finished in time. Please request it again.",
  internal: "Something went wrong while creating the export. Please request it again.",
};

export const REPORT_EXPORT_TYPE_LABELS: Readonly<Record<ReportExportType, string>> = {
  completion: "Organization completion",
  cohorts: "Cohorts",
  learners: "Learner progress",
  hours_summary: "Training hours (summary, no longer available)",
  hours_entries: "Training hours (entries, no longer available)",
  certificates: "Certificates",
  my_report: "My report",
  evidence_pack: "Evidence pack",
};
