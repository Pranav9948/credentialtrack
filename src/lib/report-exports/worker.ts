import { createHash } from "node:crypto";
import {
  EXPORT_LIMITS,
  WORKER_FAILURE_CODES,
  type ReportExportFormat,
  type ReportExportScope,
  type ReportExportType,
  type WorkerFailureCode,
} from "./model";

/**
 * The report-export WORKER core (Stage 12.6) - ONE implementation used by the local worker (in
 * the web process via `after()`, and the `npm run exports:worker` process) and by the AWS Lambda
 * handler (src/lambda/report-export-worker.ts). It depends only on the interfaces below, so it
 * has no Next.js, `server-only`, AWS or database-driver imports.
 *
 * One job:
 *   1. claim       store.claim: PostgreSQL picks ONE due job of the types this worker can build
 *                  (FOR UPDATE SKIP LOCKED) and gives it a fresh claim token - two workers never
 *                  process the same job.
 *   2. build       the builder for the job's type makes the file AS the requester (it receives
 *                  the requester's id and CURRENT role; the report functions check it again).
 *                  An AbortSignal fires before the 10-minute lease runs out.
 *   3. check       rows <= 100,000 and bytes <= the format's limit (never truncated: too_many_rows
 *                  / too_large instead).
 *   4. complete    store.complete: the database checks the claim is STILL current, the storage
 *                  limit, generates the storage key, and the file is written under it inside the
 *                  same transaction - a stale worker can never overwrite or complete anything.
 *   5. or fail     store.fail with a safe code; the database retries temporary failures
 *                  (storage_unavailable, database_unavailable: after 1 min, then 5 min; 3
 *                  attempts) and makes everything else final.
 * A worker that crashes mid-job simply stops: after the lease, another claim takes the job over
 * (attempt + 1) or fails it as "stale" after the last attempt.
 *
 * LOGGING: ids, types, attempt numbers, counts and codes only - never filter values, report rows,
 * file names, storage keys, error messages or stack traces (errors: name + code only).
 */

// ------------------------------------------------------------------------------ interfaces

/** A job the database gave THIS worker (app.claim_report_export). */
export interface ClaimedExport {
  exportId: string;
  claimToken: string;
  attempt: number;
  organizationId: string;
  /** The requester (null if the user no longer exists - the database fails such jobs). */
  requestedByUserId: string;
  /** The requester's CURRENT role in the organization (checked at claim time). */
  requesterRole: string;
  scope: ReportExportScope;
  reportType: ReportExportType;
  format: ReportExportFormat;
  enrollmentId: string | null;
  /** The validated filters. Never logged. */
  parameters: Record<string, string | number | boolean>;
  createdAt: Date;
}

/** A built file. */
export interface BuiltFile {
  bytes: Uint8Array;
  /** Rows of report data in the file (the database's authoritative count, not a guess). */
  rowCount: number;
  contentType: string;
  /**
   * Optional counts about the file for the onReady hook (Stage 12.8 evidence packs: files,
   * certificate included...). Numbers and booleans only - never data.
   */
  stats?: Readonly<Record<string, number | boolean>>;
}

/** Builds one export type (Stage 12.5 CSV, 12.7 PDF, 12.8 evidence packs). */
export type ExportBuilder = (
  job: ClaimedExport,
  context: { signal: AbortSignal },
) => Promise<BuiltFile>;

export type ExportBuilders = Partial<Record<ReportExportType, ExportBuilder>>;

/** A builder's deliberate failure with a safe code (e.g. too_many_rows from the row count). */
export class ExportBuildError extends Error {
  constructor(
    readonly code: WorkerFailureCode,
    options?: { cause?: unknown },
  ) {
    super(`Export failed: ${code}`, options);
    this.name = "ExportBuildError";
  }
}

/** Raised by a store when writing the file failed (the database change was rolled back). */
export class ExportStorageError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("Export storage failed", options);
    this.name = "ExportStorageError";
  }
}

export type CompleteOutcome = "ready" | "storage_limit" | "lost";
export type FailOutcome = { status: "queued"; nextAttemptAt: Date } | { status: "failed" } | null;

/** The trusted database functions (drizzle/0036) - see ./pg-store.ts. */
export interface ExportJobStore {
  claim(types: readonly ReportExportType[], exportId?: string): Promise<ClaimedExport | null>;
  /**
   * Records the file for the CURRENT claim and calls `write(storageKey)` inside the same
   * transaction. "lost": the claim is no longer current (write is NOT called). "storage_limit":
   * the organization's storage is full (write is NOT called; the export is failed). Throws
   * ExportStorageError if `write` failed (nothing recorded).
   */
  complete(
    job: ClaimedExport,
    file: { rowCount: number; sizeBytes: number; sha256: string },
    write: (storageKey: string) => Promise<void>,
  ): Promise<CompleteOutcome>;
  /** null: the claim is no longer current (nothing changed). */
  fail(job: ClaimedExport, code: WorkerFailureCode): Promise<FailOutcome>;
  /** Expired files still to delete, with the organization each export belongs to. */
  expire(batchSize: number): Promise<ExpiredFile[]>;
  confirmDeleted(exportId: string, storageKey: string): Promise<boolean>;
  /**
   * Stage 12.9 (optional): removes download attempts older than the rate-limit window
   * (app.purge_report_download_attempts); returns how many.
   */
  purgeDownloadAttempts?(batchSize: number): Promise<number>;
}

export interface ExpiredFile {
  exportId: string;
  organizationId: string;
  storageKey: string;
}

/** The part of the storage abstraction (src/server/storage) the worker uses. */
export interface ExportFileStorage {
  put(storageKey: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** Idempotent. `signal` bounds the call in time (Stage 12.9). */
  delete(storageKey: string, options?: { signal?: AbortSignal }): Promise<void>;
}

export interface Logger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface WorkerDeps {
  store: ExportJobStore;
  storage: ExportFileStorage;
  builders: ExportBuilders;
  log: Logger;
  now?: () => number;
  /**
   * Called once after a job became READY (its completion is already committed and audited by the
   * database as report.export_completed). Stage 12.8: the evidence pack's own audit event. Its
   * failure is logged and never changes the outcome.
   */
  onReady?: (job: ClaimedExport, file: BuiltFile) => Promise<void>;
}

// -------------------------------------------------------------------------------- helpers

const DATABASE_UNAVAILABLE = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
]);

function errorCode(error: unknown): string | undefined {
  for (let e = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/** What may be logged about an error: its name and code - never the message. */
export function safeError(error: unknown): { name: string; code?: string } {
  const name = error instanceof Error ? error.name : "unknown";
  const code = errorCode(error);
  return code && /^[A-Z0-9_]{1,32}$/i.test(code) ? { name, code } : { name };
}

/** The safe failure code for a build error. */
export function failureCodeFor(error: unknown, signal?: AbortSignal): WorkerFailureCode {
  if (error instanceof ExportBuildError) return error.code;
  if (error instanceof ExportStorageError) return "storage_unavailable";
  if (signal?.aborted) return "timeout";
  const code = errorCode(error);
  if (code === "42501") return "permission_lost";
  if (code && DATABASE_UNAVAILABLE.has(code)) return "database_unavailable";
  if (
    /Connection terminated|timeout exceeded when trying to connect/i.test(
      String((error as Error)?.message),
    )
  ) {
    return "database_unavailable";
  }
  return "internal";
}

/** Checks a built file against the limits (never truncates). */
export function checkBuiltFile(
  job: Pick<ClaimedExport, "format">,
  file: BuiltFile,
): WorkerFailureCode | null {
  if (!Number.isSafeInteger(file.rowCount) || file.rowCount < 0) return "internal";
  if (file.rowCount > EXPORT_LIMITS.backgroundMaxRows) return "too_many_rows";
  if (!(file.bytes instanceof Uint8Array) || file.bytes.length < 1) return "internal";
  if (file.bytes.length > EXPORT_LIMITS.maxBytes[job.format]) return "too_large";
  if (
    typeof file.contentType !== "string" ||
    !/^[a-z]+\/[a-z0-9.+-]+(; ?charset=utf-8)?$/i.test(file.contentType)
  ) {
    return "internal";
  }
  return null;
}

// ------------------------------------------------------------------------------- one job

export type JobOutcome =
  | { kind: "idle" }
  | { kind: "ready"; exportId: string; rows: number; bytes: number }
  | { kind: "failed"; exportId: string; code: WorkerFailureCode | "storage_limit" }
  | { kind: "retry"; exportId: string; code: WorkerFailureCode }
  | { kind: "lost"; exportId: string }
  | { kind: "error"; exportId?: string };

export interface JobOptions {
  /** Only this export (the request that just queued it). */
  exportId?: string;
  /** Leave the build this many ms before the lease runs out. Default 60 s. */
  leaseMarginMs?: number;
  /** Absolute deadline (ms since epoch) for the build, e.g. the Lambda's remaining time. */
  deadline?: number;
}

/** Claims and processes at most ONE job. Never throws (store failures -> { kind: "error" }). */
export async function processNextExport(
  deps: WorkerDeps,
  options: JobOptions = {},
): Promise<JobOutcome> {
  const { store, storage, builders, log } = deps;
  const now = deps.now ?? Date.now;
  const types = (Object.keys(builders) as ReportExportType[]).filter(
    (t) => typeof builders[t] === "function",
  );
  if (types.length === 0) return { kind: "idle" };

  let job: ClaimedExport | null;
  try {
    job = await store.claim(types, options.exportId);
  } catch (error) {
    log.error({ err: safeError(error) }, "Could not claim an export");
    return { kind: "error" };
  }
  if (!job) return { kind: "idle" };
  const ids = { exportId: job.exportId, reportType: job.reportType, attempt: job.attempt };
  log.info(ids, "Export claimed");

  const fail = async (code: WorkerFailureCode, error?: unknown): Promise<JobOutcome> => {
    try {
      const result = await store.fail(job, code);
      if (!result) {
        log.warn({ ...ids, code }, "Export claim was lost before the failure was recorded");
        return { kind: "lost", exportId: job.exportId };
      }
      const fields = { ...ids, code, ...(error ? { err: safeError(error) } : {}) };
      if (result.status === "queued") {
        log.warn(fields, "Export attempt failed; it will be retried");
        return { kind: "retry", exportId: job.exportId, code };
      }
      log.warn(fields, "Export failed");
      return { kind: "failed", exportId: job.exportId, code };
    } catch (storeError) {
      // The lease will run out and the job will be taken over (or failed as stale).
      log.error(
        { ...ids, code, err: safeError(storeError) },
        "Could not record the export failure",
      );
      return { kind: "error", exportId: job.exportId };
    }
  };

  const builder = builders[job.reportType];
  if (!builder) return fail("unsupported");

  // Stop building before the lease (or the caller's deadline) runs out.
  const leaseEnd = now() + EXPORT_LIMITS.leaseMs - (options.leaseMarginMs ?? 60_000);
  const deadline = Math.min(leaseEnd, options.deadline ?? Number.POSITIVE_INFINITY);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - now()));
  let file: BuiltFile;
  try {
    file = await builder(job, { signal: controller.signal });
    if (controller.signal.aborted) throw new ExportBuildError("timeout");
  } catch (error) {
    clearTimeout(timer);
    return fail(failureCodeFor(error, controller.signal), error);
  }
  clearTimeout(timer);

  const problem = checkBuiltFile(job, file);
  if (problem) return fail(problem);

  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  let outcome: CompleteOutcome;
  let writtenKey: string | null = null;
  try {
    outcome = await store.complete(
      job,
      { rowCount: file.rowCount, sizeBytes: file.bytes.length, sha256 },
      async (key) => {
        writtenKey = key;
        await storage.put(key, file.bytes, file.contentType);
      },
    );
  } catch (error) {
    // Nothing was recorded: remove a (partial) file so no orphan stays in storage.
    if (writtenKey) {
      await storage.delete(writtenKey).catch((deleteError: unknown) => {
        log.warn(
          { ...ids, err: safeError(deleteError) },
          "A partial export file could not be removed",
        );
      });
    }
    return fail(failureCodeFor(error), error);
  }
  if (outcome === "lost") {
    log.warn(ids, "Export claim was lost; the result was discarded");
    return { kind: "lost", exportId: job.exportId };
  }
  if (outcome === "storage_limit") {
    log.warn({ ...ids, code: "storage_limit" }, "Export failed");
    return { kind: "failed", exportId: job.exportId, code: "storage_limit" };
  }
  log.info({ ...ids, rows: file.rowCount, bytes: file.bytes.length }, "Export ready");
  if (deps.onReady) {
    try {
      await deps.onReady(job, file);
    } catch (error) {
      log.error({ ...ids, err: safeError(error) }, "Export ready hook failed");
    }
  }
  return { kind: "ready", exportId: job.exportId, rows: file.rowCount, bytes: file.bytes.length };
}

// ------------------------------------------------------------------------------ many jobs

export interface RunOptions {
  /** Process at most this many jobs. Default 10. */
  maxJobs?: number;
  /** Graceful shutdown: once aborted, the current job finishes and no new job is claimed. */
  signal?: AbortSignal;
  /** Milliseconds left (Lambda: context.getRemainingTimeInMillis). */
  remainingMs?: () => number;
  /** Do not START a job with less time than this left. Default 60 s. */
  minRemainingMs?: number;
  /** Only this export (then at most one job). */
  exportId?: string;
}

export interface RunSummary {
  stoppedBecause: "idle" | "max-jobs" | "time" | "shutdown" | "error";
  claimed: number;
  ready: number;
  failed: number;
  retried: number;
  lost: number;
  errors: number;
}

/** Processes jobs until none is due, the job limit, time runs short or shutdown. Never throws. */
export async function runExportWorker(
  deps: WorkerDeps,
  options: RunOptions = {},
): Promise<RunSummary> {
  const maxJobs = options.maxJobs ?? 10;
  if (!Number.isInteger(maxJobs) || maxJobs < 1)
    throw new RangeError("maxJobs must be a positive integer");
  const minRemaining = options.minRemainingMs ?? 60_000;
  const now = deps.now ?? Date.now;
  const s: RunSummary = {
    stoppedBecause: "idle",
    claimed: 0,
    ready: 0,
    failed: 0,
    retried: 0,
    lost: 0,
    errors: 0,
  };
  const done = (why: RunSummary["stoppedBecause"]) => {
    s.stoppedBecause = why;
    deps.log.info({ ...s }, "Export worker run finished");
    return s;
  };

  for (;;) {
    if (options.signal?.aborted) return done("shutdown");
    if (s.claimed >= maxJobs) return done("max-jobs");
    const remaining = options.remainingMs?.();
    if (remaining !== undefined && remaining < minRemaining) return done("time");
    const outcome = await processNextExport(deps, {
      exportId: options.exportId,
      deadline: remaining !== undefined ? now() + remaining - 15_000 : undefined,
    });
    if (outcome.kind === "idle") return done("idle");
    s.claimed += outcome.exportId ? 1 : 0;
    if (outcome.kind === "ready") s.ready++;
    else if (outcome.kind === "failed") s.failed++;
    else if (outcome.kind === "retry") s.retried++;
    else if (outcome.kind === "lost") s.lost++;
    else if (outcome.kind === "error") {
      s.errors++;
      // The database (or claim) is failing: stop; the next run tries again.
      return done("error");
    }
    if (options.exportId) return done("idle");
  }
}

// -------------------------------------------------------------------------------- clean-up

/** Bound on deleting one expired file (Stage 12.9; the project's timeout for external calls). */
export const CLEANUP_DELETE_TIMEOUT_MS = 5_000;

export interface CleanupSummary {
  batches: number;
  deleted: number;
  deleteFailures: number;
  stoppedBecause: "done" | "max-batches" | "storage-failing" | "error";
}

/**
 * Retention (design §13): marks due exports expired and queued jobs older than 24 hours failed
 * (in the database), then deletes the expired files from storage and confirms each deletion.
 * A file that cannot be deleted stays listed (file_deleted_at empty) and is retried next run;
 * downloads are already refused. Idempotent. Never throws.
 */
export async function runExportCleanup(
  deps: Pick<WorkerDeps, "store" | "storage" | "log">,
  options: { batchSize?: number; maxBatches?: number } = {},
): Promise<CleanupSummary> {
  const batchSize = options.batchSize ?? 100;
  const maxBatches = options.maxBatches ?? 10;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new RangeError("batchSize must be an integer between 1 and 1000");
  }
  const s: CleanupSummary = { batches: 0, deleted: 0, deleteFailures: 0, stoppedBecause: "done" };
  const done = (why: CleanupSummary["stoppedBecause"]) => {
    s.stoppedBecause = why;
    deps.log.info({ ...s }, "Export clean-up finished");
    return s;
  };
  // Stage 12.9: also forget download attempts older than the rate-limit window (never throws).
  const finish = async (why: CleanupSummary["stoppedBecause"]) => {
    if (deps.store.purgeDownloadAttempts) {
      try {
        const purged = await deps.store.purgeDownloadAttempts(10_000);
        deps.log.info({ purged }, "Export download attempts purged");
      } catch (error) {
        deps.log.error({ err: safeError(error) }, "Export download attempts could not be purged");
      }
    }
    return done(why);
  };
  for (;;) {
    if (s.batches >= maxBatches) return finish("max-batches");
    let due: ExpiredFile[];
    try {
      due = await deps.store.expire(batchSize);
    } catch (error) {
      deps.log.error({ err: safeError(error) }, "Export clean-up failed");
      return finish("error");
    }
    s.batches++;
    let deletedNow = 0;
    for (const item of due) {
      // Stage 12.9: delete ONLY a key inside the export's own organization's namespace
      // ("<organization id>/..."; the storage layer also validates the exact key pattern). The
      // database guarantees this (CHECK); a mismatch means something is wrong - never delete.
      if (!item.organizationId || !item.storageKey.startsWith(`${item.organizationId}/`)) {
        s.deleteFailures++;
        deps.log.error(
          { exportId: item.exportId, code: "key_namespace_mismatch" },
          "Export file NOT deleted: its key is outside its organization",
        );
        continue;
      }
      try {
        await deps.storage.delete(item.storageKey, {
          signal: AbortSignal.timeout(CLEANUP_DELETE_TIMEOUT_MS),
        });
      } catch (error) {
        s.deleteFailures++;
        deps.log.warn(
          { exportId: item.exportId, err: safeError(error) },
          "Export file could not be deleted; retried next run",
        );
        continue;
      }
      try {
        if (await deps.store.confirmDeleted(item.exportId, item.storageKey)) deletedNow++;
      } catch (error) {
        deps.log.error({ err: safeError(error) }, "Export clean-up failed");
        return finish("error");
      }
    }
    s.deleted += deletedNow;
    if (due.length < batchSize) return finish("done");
    // A full batch where nothing could be deleted: storage is failing - stop, retry next run.
    if (deletedNow === 0) return finish("storage-failing");
  }
}

/** Structured JSON lines to stdout (CloudWatch / the local worker's terminal). */
export function jsonLogger(write: (line: string) => void = (l) => console.log(l)): Logger {
  const emit = (level: string) => (fields: Record<string, unknown>, message: string) =>
    write(JSON.stringify({ level, time: new Date().toISOString(), msg: message, ...fields }));
  return { info: emit("info"), warn: emit("warn"), error: emit("error") };
}

/** Every worker failure code is a known one (exported for tests). */
export const KNOWN_WORKER_CODES: ReadonlySet<string> = new Set(WORKER_FAILURE_CODES);
