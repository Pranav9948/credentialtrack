import "server-only";
import { sql } from "drizzle-orm";
import { CSV_CONTENT_TYPE } from "@/lib/report-exports/csv";
import { withDbContext } from "@/server/db/context";
import type { MemberRole } from "@/server/db/schema";
import { InternalError, UnavailableError } from "@/server/errors";
import { logger } from "@/server/log/logger";
import { createRateLimiter } from "@/server/rate-limit";
import { getFileStorage } from "@/server/storage/config";
import {
  LinkExpiredError,
  type DownloadLink,
  type FileStorage,
} from "@/server/storage/file-storage";
import { isStorageKey } from "@/server/storage/keys";
import { dbContext, idParam, type OrgActor } from "@/server/training/common";
import { exportFileName, isCsvReportType, type CsvReportType } from "./csv-reports";
import { ZIP_CONTENT_TYPE } from "./evidence-zip";
import { PDF_CONTENT_TYPE } from "./pdf-reports";
import { exportsErrorFor } from "./service";

/**
 * Downloading an export (Stage 12.9, docs/stage-12.9-design.md §3). One function for the page
 * route and the API endpoint:
 *
 *   T1  app.authorize_export_download (drizzle/0039) - the SHARED rate limit (30 per user, 300
 *       per organization in any 10 minutes, all app instances) and a FRESH authorization:
 *       requester only (R2 - owners and admins cannot download other people's exports), the
 *       requester's current role, membership and organization, ready, not expired. Refusals are
 *       audited there. Short transaction, no storage I/O.
 *   --  OUTSIDE any transaction: the file must exist in storage with its recorded size (5-second
 *       timeout), then a link is signed (local cryptography, no I/O) that expires after 5
 *       minutes or at the export's expiry, whichever is first. Problems are audited
 *       (report.export_download_storage_unavailable) and the link is never returned.
 *   T2  app.record_export_download_link - authorizes AGAIN and records
 *       report.export_download_link_issued. The link is returned ONLY after T2 commits (fail
 *       closed: no link leaves the server without its audit row). A permission removed while
 *       storage was checked is caught here and the link discarded.
 *
 * Results: a link; or a refusal - "not_found" for EVERY inaccessible export (unknown id,
 * another organization's, someone else's, expired, not ready, role/membership/organization no
 * longer active, file missing - the caller cannot tell them apart), "rate_limited", or
 * "unavailable" (storage). A database failure throws (503 at the routes). The storage key,
 * the link and any storage message are never logged or audited.
 */

type Actor = OrgActor & { role: MemberRole; org: { id: string; slug: string } };

export type ExportDownloadResult =
  | { ok: true; link: DownloadLink }
  | { ok: false; refusal: "not_found" | "unavailable" }
  | { ok: false; refusal: "rate_limited"; limit: "user" | "organization" };

/** The AUTHORITATIVE limits, enforced by PostgreSQL for all app instances (drizzle/0039). */
export const EXPORT_DOWNLOAD_LIMIT = {
  perUser: 30,
  perOrganization: 300,
  windowMs: 10 * 60_000,
} as const;
/**
 * A per-process pre-filter in front of the shared limit: spares the database during a flood from
 * one user on one instance. Deliberately LOOSER (twice the user limit) so that PostgreSQL - not
 * this counter - normally refuses, and audits, the request over the limit.
 */
export const EXPORT_DOWNLOAD_PREFILTER = { max: 60, windowMs: 10 * 60_000 };
export const exportDownloadLimiter = createRateLimiter(EXPORT_DOWNLOAD_PREFILTER);

/** Bound on the storage check (the project's timeout for external calls). */
export const STORAGE_CHECK_TIMEOUT_MS = 5_000;
/**
 * Bound on waiting for the shared limiter (its per-organization lock is normally held for a few
 * milliseconds). Longer means the limiter cannot be consulted: 503, never a bypass.
 */
export const LIMITER_LOCK_TIMEOUT_MS = 5_000;
/** lock_not_available, query_canceled (statement timeout): the limiter did not answer in time. */
const LIMITER_TIMEOUT_CODES = new Set(["55P03", "57014"]);

/** Storage problems after T1 allowed the caller (the audit reasons of 0039). */
type StorageProblem = "file_missing" | "file_mismatch" | "timeout" | "error" | "link_failed";

interface AuthorizeRow extends Record<string, unknown> {
  outcome: "allowed" | "denied" | "rate_limited";
  reason: string | null;
  storage_key: string | null;
  report_type: string | null;
  format: string | null;
  size_bytes: number | null;
  completed_at: Date | string | null;
  expires_at: Date | string | null;
}

const NOT_FOUND = { ok: false, refusal: "not_found" } as const;

/** The PostgreSQL error code of an error or its causes (drizzle wraps driver errors). */
function databaseCode(error: unknown): string | undefined {
  for (let e = error, depth = 0; e && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}
const UNAVAILABLE = { ok: false, refusal: "unavailable" } as const;

export async function downloadExport(
  actor: Actor,
  exportId: string,
  storageOverride?: FileStorage | null,
  options: { timeoutMs?: number } = {},
): Promise<ExportDownloadResult> {
  const storage = storageOverride === undefined ? getFileStorage() : storageOverride;
  if (!storage) throw new UnavailableError("Export downloads are not available right now.");
  if (!idParam.safeParse(exportId).success) return NOT_FOUND;
  const context = dbContext(actor);

  // ---- T1: shared limit + fresh authorization (refusals audited by the database).
  let row: AuthorizeRow | undefined;
  try {
    row = await withDbContext(context, async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LIMITER_LOCK_TIMEOUT_MS}ms'`));
      const { rows } = await tx.execute<AuthorizeRow>(
        sql`SELECT outcome, reason, storage_key, report_type::text AS report_type,
                   format::text AS format, size_bytes, completed_at, expires_at
              FROM app.authorize_export_download(${actor.org.id}::uuid, ${exportId}::uuid)`,
      );
      return rows[0];
    });
  } catch (error) {
    if (LIMITER_TIMEOUT_CODES.has(databaseCode(error) ?? "")) {
      logger.warn({ orgId: actor.org.id }, "Export download: the rate limiter did not answer");
      throw new UnavailableError("Downloads are temporarily unavailable. Please try again.", {
        cause: error,
      });
    }
    throw exportsErrorFor(error);
  }
  if (!row) return NOT_FOUND;
  if (row.outcome === "rate_limited") {
    const limit = row.reason === "organization" ? "organization" : "user";
    logger.info({ userId: actor.user.id, orgId: actor.org.id, limit }, "Export download limited");
    return { ok: false, refusal: "rate_limited", limit };
  }
  if (row.outcome !== "allowed") return NOT_FOUND;

  const key = row.storage_key;
  if (!isStorageKey(key) || !row.completed_at || !row.expires_at || row.size_bytes === null) {
    throw new InternalError("Export: invalid file");
  }
  // CSV (12.5) and PDF (12.7) reports; evidence packs (ZIP, 12.8).
  const evidence = row.report_type === "evidence_pack" && row.format === "zip";
  const report = (row.format === "csv" || row.format === "pdf") && isCsvReportType(row.report_type);
  if (!evidence && !report) throw new InternalError("Export: unsupported format");
  const format = row.format as "csv" | "pdf" | "zip";
  const expiresAt = new Date(row.expires_at);

  // ---- Storage, outside any transaction and bounded in time.
  let problem: StorageProblem | null = null;
  let link: DownloadLink | null = null;
  try {
    // Export files live in their own area (Stage 12.10).
    const object = await storage.head("exports", key, {
      tags: false,
      signal: AbortSignal.timeout(options.timeoutMs ?? STORAGE_CHECK_TIMEOUT_MS),
    });
    if (!object) problem = "file_missing";
    else if (object.sizeBytes !== Number(row.size_bytes)) problem = "file_mismatch";
  } catch (error) {
    problem = (error as Error)?.name === "TimeoutError" ? "timeout" : "error";
  }
  if (!problem) {
    try {
      link = await storage.createDownloadLink({
        area: "exports",
        key,
        fileName: exportFileName(
          evidence ? "evidence_pack" : (row.report_type as CsvReportType),
          actor.org.slug,
          new Date(row.completed_at),
          format,
        ),
        contentType:
          format === "zip"
            ? ZIP_CONTENT_TYPE
            : format === "pdf"
              ? PDF_CONTENT_TYPE
              : CSV_CONTENT_TYPE,
        disposition: "attachment",
        notAfter: expiresAt,
      });
    } catch (error) {
      // Less than a second of the export left: it is (about to be) expired - like any other
      // inaccessible export. Anything else: signing failed.
      if (error instanceof LinkExpiredError) return NOT_FOUND;
      problem = "link_failed";
    }
  }

  if (problem || !link) {
    const code = problem ?? "link_failed";
    logger.warn({ exportId, code }, "Export download: storage problem");
    try {
      await withDbContext(context, (tx) =>
        tx.execute(
          sql`SELECT app.record_export_download_unavailable(${actor.org.id}::uuid,
                                                            ${exportId}::uuid, ${code})`,
        ),
      );
    } catch (error) {
      logger.error(
        { exportId, errorName: (error as Error)?.name ?? "unknown" },
        "Export download: the storage problem could not be audited",
      );
    }
    // A missing or different file is just "not available" for the requester; a storage
    // outage is temporary.
    return code === "file_missing" || code === "file_mismatch" ? NOT_FOUND : UNAVAILABLE;
  }

  // ---- T2: authorize again and record the issued link; only then is it returned.
  const issued = link;
  let recorded: boolean;
  try {
    recorded = await withDbContext(context, async (tx) => {
      const { rows } = await tx.execute<{ ok: boolean }>(
        sql`SELECT app.record_export_download_link(${actor.org.id}::uuid, ${exportId}::uuid,
                                                   ${issued.expiresAt.toISOString()}::timestamptz) AS ok`,
      );
      return rows[0]?.ok === true;
    });
  } catch (error) {
    // The link is discarded: never returned without its audit row.
    throw exportsErrorFor(error);
  }
  if (!recorded) return NOT_FOUND;
  return { ok: true, link: issued };
}
