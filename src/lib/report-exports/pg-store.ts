import type pg from "pg";
import { REPORT_EXPORT_TYPES, type ReportExportType, type WorkerFailureCode } from "./model";
import {
  ExportStorageError,
  type ClaimedExport,
  type CompleteOutcome,
  type ExportJobStore,
  type FailOutcome,
} from "./worker";

/**
 * The worker's job store over a node-postgres pool (Stage 12.6): each method is one call of a
 * trusted function in drizzle/0036_report_exports.sql, as the application role, with NO session
 * context (the functions take everything they need from the job row). Used by the local worker
 * (the app's pool) and the Lambda (its own one-connection pool).
 */

export type Pool = Pick<pg.Pool, "query" | "connect">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toClaim(row: Record<string, unknown>): ClaimedExport {
  const id = (v: unknown) => {
    if (typeof v !== "string" || !UUID.test(v)) throw new Error("Unexpected result");
    return v;
  };
  const type = row.report_type as ReportExportType;
  if (!REPORT_EXPORT_TYPES.includes(type)) throw new Error("Unexpected result");
  const parameters = row.parameters;
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
    throw new Error("Unexpected result");
  }
  return {
    exportId: id(row.export_id),
    claimToken: id(row.claim_token),
    attempt: Number(row.attempt),
    organizationId: id(row.organization_id),
    requestedByUserId: id(row.requested_by_user_id),
    requesterRole: String(row.requester_role),
    scope: row.scope as ClaimedExport["scope"],
    reportType: type,
    format: row.format as ClaimedExport["format"],
    enrollmentId: row.enrollment_id === null ? null : id(row.enrollment_id),
    parameters: parameters as ClaimedExport["parameters"],
    createdAt: new Date(row.created_at as string | Date),
  };
}

export function createPgExportStore(pool: Pool): ExportJobStore {
  return {
    async claim(types, exportId) {
      const { rows } = await pool.query(
        "SELECT * FROM app.claim_report_export($1::public.report_export_type[], $2::uuid)",
        [types, exportId ?? null],
      );
      return rows.length === 1 ? toClaim(rows[0]) : null;
    },

    async complete(job, file, write): Promise<CompleteOutcome> {
      const client = await pool.connect();
      let open = false;
      try {
        await client.query("BEGIN");
        open = true;
        const { rows } = await client.query(
          "SELECT status, storage_key FROM app.complete_report_export($1, $2, $3, $4, $5)",
          [job.exportId, job.claimToken, file.rowCount, file.sizeBytes, file.sha256],
        );
        if (rows.length !== 1) {
          await client.query("ROLLBACK");
          open = false;
          return "lost";
        }
        if (rows[0].status === "failed") {
          await client.query("COMMIT");
          open = false;
          return "storage_limit";
        }
        const key = rows[0].storage_key as string;
        try {
          await write(key);
        } catch (error) {
          await client.query("ROLLBACK");
          open = false;
          throw new ExportStorageError({ cause: error });
        }
        await client.query("COMMIT");
        open = false;
        return "ready";
      } catch (error) {
        if (open) await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    async fail(job, code: WorkerFailureCode): Promise<FailOutcome> {
      const { rows } = await pool.query(
        "SELECT status, next_attempt_at FROM app.fail_report_export($1, $2, $3)",
        [job.exportId, job.claimToken, code],
      );
      if (rows.length !== 1) return null;
      return rows[0].status === "queued"
        ? { status: "queued", nextAttemptAt: new Date(rows[0].next_attempt_at) }
        : { status: "failed" };
    },

    async expire(batchSize) {
      const { rows } = await pool.query(
        "SELECT export_id, organization_id, storage_key FROM app.expire_report_exports($1)",
        [batchSize],
      );
      return rows.map((r) => ({
        exportId: r.export_id as string,
        organizationId: r.organization_id as string,
        storageKey: r.storage_key as string,
      }));
    },

    async purgeDownloadAttempts(batchSize) {
      const { rows } = await pool.query("SELECT app.purge_report_download_attempts($1) AS purged", [
        batchSize,
      ]);
      return Number(rows[0]?.purged ?? 0);
    },

    async confirmDeleted(exportId, storageKey) {
      const { rows } = await pool.query("SELECT app.confirm_export_deleted($1, $2) AS ok", [
        exportId,
        storageKey,
      ]);
      return rows[0]?.ok === true;
    },
  };
}
