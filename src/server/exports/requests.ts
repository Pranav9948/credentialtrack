import "server-only";
import { sql } from "drizzle-orm";
import { exportMode, type ReportExportStatus } from "@/lib/report-exports/model";
import { processNextExport, type WorkerDeps } from "@/lib/report-exports/worker";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import { auditEvents, type MemberRole } from "@/server/db/schema";
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  RateLimitedError,
  RuleViolationError,
  UnavailableError,
  ValidationError,
  databaseError,
} from "@/server/errors";
import { logger } from "@/server/log/logger";
import { createRateLimiter } from "@/server/rate-limit";
import { dbContext, idParam, type OrgActor } from "@/server/training/common";
import { EXPORT_BUILDERS } from "./builders";
import {
  countCsvRows,
  exportParameters,
  isCsvReportType,
  needsBackground,
  type CsvReportType,
} from "./csv-reports";
import { exportWorkerDeps, scheduleExportWork } from "./local-worker";
import { pdfRowCapacity } from "./pdf-reports";
import { EXPORTS_FORBIDDEN, exportsErrorFor } from "./service";

/**
 * Requesting a CSV (Stage 12.5) or PDF (Stage 12.7) export (design §10, §11, §14). ONE pipeline
 * for every export:
 *
 *   1. permission (reports:view), file storage on, filters validated (the report's strict
 *      schema), per-user burst limit (20 requests per 10 minutes - in-memory, per process,
 *      design §10; the AUTHORITATIVE limits are in PostgreSQL);
 *   2. the row count from the report function itself decides the mode (design §11):
 *      CSV <= 2,000 rows -> built now, during the request; more -> background; > 100,000 ->
 *      refused. PDF: ALWAYS background; refused when the rows cannot fit in 200 pages.
 *      A learner export with an eligibility/assessment/certificate filter or the eligibility
 *      sort always runs in the background (each database call evaluates every enrollment;
 *      approved 2026-12-07);
 *   3. app.request_report_export queues it (limits: 2 active per user, 5 per organization,
 *      500 MB stored per organization; an identical active request returns the existing one);
 *   4. small exports go queued -> running -> ready NOW through the shared worker core (claim by
 *      export id, build as the requester, record + store in one transaction) - the approved
 *      single lifecycle; then `report.exported` is audited with mode "sync";
 *      larger ones are handed to the background worker (after the response).
 *
 * Audit details never contain report data, filter text, file names or storage keys.
 */

type Actor = OrgActor & { role: MemberRole };

/** Design §10: export requests per user (burst protection, per process). */
export const EXPORT_REQUEST_LIMIT = { max: 20, windowMs: 10 * 60_000 };
export const exportRequestLimiter = createRateLimiter(EXPORT_REQUEST_LIMIT);

/** A small export must finish within this time during the request. */
const SYNC_BUILD_MS = 60_000;

export const EXPORTS_OFF = "Exports are not available right now.";

export interface ExportRequestResult {
  exportId: string;
  status: ReportExportStatus;
  /** false: an identical export was already queued or running - that one is returned. */
  created: boolean;
  mode: "sync" | "background";
  /** Set when the small export failed during the request (a safe code). */
  failureCode?: string;
}

const LIMIT_MESSAGES: Record<string, () => AppError> = {
  user_limit: () =>
    new RateLimitedError(
      "You already have 2 exports in progress. Please wait until one of them finishes.",
    ),
  organization_limit: () =>
    new RateLimitedError(
      "Your organization already has 5 exports in progress. Please try again in a few minutes.",
    ),
  storage_limit: () =>
    new RuleViolationError(
      "Your organization's export storage is full. Try again when older exports expire.",
    ),
};

/** PostgreSQL DETAIL of a (possibly wrapped) database error - only our fixed limit codes. */
function limitDetail(error: unknown): string | undefined {
  for (let e = error, depth = 0; e && typeof e === "object" && depth < 3; depth++) {
    const detail = (e as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail in LIMIT_MESSAGES) return detail;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Any failure of a request -> a safe AppError (pure; exported for tests). */
export function exportRequestErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const db = databaseError(error);
  if (db?.code === "53400") {
    return LIMIT_MESSAGES[limitDetail(error) ?? "user_limit"]();
  }
  if (db?.code === "22023")
    return new ValidationError("Please check the filters.", { cause: error });
  return exportsErrorFor(error);
}

export interface RequestDeps {
  /** The worker dependencies (null = file storage off). */
  workerDeps: () => WorkerDeps | null;
  /** Hands an export to the background worker (after the response). */
  schedule: (exportId: string) => void;
}

const defaultDeps: RequestDeps = {
  workerDeps: () => exportWorkerDeps(),
  schedule: (exportId) => scheduleExportWork({ exportId }),
};

const log = logger.child({ component: "report-exports" });

export type ReportFileFormat = "csv" | "pdf";

export const isReportFileFormat = (v: unknown): v is ReportFileFormat => v === "csv" || v === "pdf";

/** Stage 12.5 entry point: a CSV export. */
export function requestCsvExport(
  actor: Actor,
  type: unknown,
  query: Record<string, unknown>,
  deps: RequestDeps = defaultDeps,
): Promise<ExportRequestResult> {
  return requestReportExport(actor, type, "csv", query, deps);
}

/** A staff report export in `format` (csv / pdf); the organization is the session's. */
export async function requestReportExport(
  actor: Actor,
  type: unknown,
  format: unknown,
  query: Record<string, unknown>,
  deps: RequestDeps = defaultDeps,
): Promise<ExportRequestResult> {
  if (!hasPermission(actor.role, "reports:view")) throw new ForbiddenError(EXPORTS_FORBIDDEN);
  if (!isCsvReportType(type)) throw new ValidationError("Unknown report.");
  if (!isReportFileFormat(format)) throw new ValidationError("Unknown file format.");
  const workerDeps = deps.workerDeps();
  if (!workerDeps) throw new UnavailableError(EXPORTS_OFF);
  const parameters = exportParameters(type, query);
  if (!exportRequestLimiter.take(actor.user.id)) {
    throw new RateLimitedError(
      "Too many export requests. Please wait a few minutes and try again.",
    );
  }

  try {
    let mode: ExportRequestResult["mode"] = "background";
    if (!needsBackground(type, parameters)) {
      const rows = await countCsvRows(actor, type, parameters);
      const decided = exportMode(format, rows);
      if (decided.mode === "refused") {
        throw new RuleViolationError(
          "This report has more than 100,000 rows. Narrow the filters and try again.",
        );
      }
      if (format === "pdf" && rows > pdfRowCapacity(type)) {
        throw new RuleViolationError(
          "This report is too long for a PDF (200 pages at most). Narrow the filters or export a CSV instead.",
        );
      }
      mode = decided.mode;
    }

    const queued = await withDbContext(dbContext(actor), async (tx) => {
      const { rows } = await tx.execute<{ export_id: string; status: string; created: boolean }>(
        sql`SELECT export_id, status::text AS status, created
              FROM app.request_report_export(${actor.org.id}::uuid, 'organization',
                     ${type}::public.report_export_type,
                     ${format}::public.report_export_format,
                     ${JSON.stringify(parameters)}::jsonb)`,
      );
      return rows[0];
    });
    if (!queued) throw new NotFoundError();
    const result: ExportRequestResult = {
      exportId: queued.export_id,
      status: queued.status as ReportExportStatus,
      created: queued.created,
      mode,
    };
    if (!queued.created) return result;
    if (mode === "background") {
      deps.schedule(result.exportId);
      return result;
    }
    // Only small CSVs get here (exportMode never chooses "sync" for a PDF).
    return await buildNow(actor, type, result, workerDeps, deps);
  } catch (error) {
    throw exportRequestErrorFor(error);
  }
}

/** The small-export path: queued -> running -> ready within this request. */
async function buildNow(
  actor: Actor,
  type: CsvReportType,
  result: ExportRequestResult,
  workerDeps: WorkerDeps,
  deps: RequestDeps,
): Promise<ExportRequestResult> {
  const outcome = await processNextExport(
    { ...workerDeps, builders: { [type]: EXPORT_BUILDERS[type] } },
    { exportId: result.exportId, deadline: Date.now() + SYNC_BUILD_MS },
  );
  switch (outcome.kind) {
    case "ready":
      await auditExported(actor, type, result.exportId, outcome);
      return { ...result, status: "ready" };
    case "failed":
      return { ...result, status: "failed", failureCode: outcome.code };
    case "retry":
      // A temporary failure: the database queued it again; the background worker retries.
      deps.schedule(result.exportId);
      return { ...result, status: "queued", mode: "background" };
    default:
      // Another worker took it first ("idle"/"lost"), or the database failed ("error"): it
      // stays in the queue and the background worker finishes it.
      deps.schedule(result.exportId);
      return { ...result, status: "queued", mode: "background" };
  }
}

/**
 * `report.exported` (design §14): a small file was built during the request. Written by the
 * requester's session after the file was recorded (the completion itself is audited by the
 * database as report.export_completed). Details: report, format, mode, rows, bytes - never data.
 */
async function auditExported(
  actor: Actor,
  type: CsvReportType,
  exportId: string,
  outcome: { rows: number; bytes: number },
) {
  try {
    await withDbContext(dbContext(actor), (tx) =>
      tx.insert(auditEvents).values({
        organizationId: actor.org.id,
        actorUserId: actor.user.id,
        action: "report.exported",
        targetType: "report_export",
        targetId: exportId,
        details: {
          report: type,
          format: "csv",
          mode: "sync",
          rows: outcome.rows,
          bytes: outcome.bytes,
        },
      }),
    );
  } catch (error) {
    // The export is ready and its completion is audited by the database; log ids only.
    log.error({ exportId, err: { name: (error as Error)?.name } }, "report.exported audit failed");
  }
}

// ------------------------------------------------------------------ Stage 12.8: evidence packs

export const EVIDENCE_PACK_FORBIDDEN =
  "Only coordinators, admins, owners and the learner can create an evidence pack.";

/**
 * Requests ONE enrollment's evidence pack (ZIP; always built in the background). The scope comes
 * from the session's role, never from the browser: owner/admin/coordinator (reports:view) ->
 * "organization" (any enrollment of the organization); the learner (records:view-own) -> "own"
 * (only their own enrollment, while app.learner_can_view_hours allows). app.request_report_export
 * checks the role, the enrollment's organization and ownership again and applies the limits;
 * an enrollment it does not accept is "not found" (same as an unknown id). The worker checks
 * everything again when it builds the pack.
 */
export async function requestEvidencePack(
  actor: Actor,
  enrollmentId: unknown,
  deps: RequestDeps = defaultDeps,
): Promise<ExportRequestResult> {
  const scope = hasPermission(actor.role, "reports:view")
    ? "organization"
    : hasPermission(actor.role, "records:view-own")
      ? "own"
      : null;
  if (!scope) throw new ForbiddenError(EVIDENCE_PACK_FORBIDDEN);
  if (typeof enrollmentId !== "string" || !idParam.safeParse(enrollmentId).success) {
    throw new NotFoundError("Enrollment not found.");
  }
  if (!deps.workerDeps()) throw new UnavailableError(EXPORTS_OFF);
  if (!exportRequestLimiter.take(actor.user.id)) {
    throw new RateLimitedError(
      "Too many export requests. Please wait a few minutes and try again.",
    );
  }
  try {
    const queued = await withDbContext(dbContext(actor), async (tx) => {
      const { rows } = await tx.execute<{ export_id: string; status: string; created: boolean }>(
        sql`SELECT export_id, status::text AS status, created
              FROM app.request_report_export(${actor.org.id}::uuid,
                     ${scope}::public.report_export_scope, 'evidence_pack', 'zip', '{}'::jsonb,
                     ${enrollmentId}::uuid)`,
      );
      return rows[0];
    });
    if (!queued) throw new NotFoundError("Enrollment not found.");
    const result: ExportRequestResult = {
      exportId: queued.export_id,
      status: queued.status as ReportExportStatus,
      created: queued.created,
      mode: "background",
    };
    if (queued.created) deps.schedule(result.exportId);
    return result;
  } catch (error) {
    throw exportRequestErrorFor(error);
  }
}
