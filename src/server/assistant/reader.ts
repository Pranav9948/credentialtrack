import type pg from "pg";
import { classifyProcessorError } from "@/server/integrations/processor/classify";
import { ReadError, type ReadFailure } from "./extract";
import type { ReadPieces } from "./isolated";
import type { Piece } from "./pieces";

/**
 * The worker that reads approved materials and deletes old log rows (Stage 14.3), shared by the
 * Lambda (src/lambda/assistant-reader.ts) and the local command (scripts/assistant/run.mts). The table assistant_materials is the queue: PostgreSQL gives each material to one
 * worker, refuses late results and plans the repeats (drizzle/0059). A worker that is cut off
 * leaves nothing half-done: after 10 minutes another run takes the material over, three times at
 * most.
 *
 * Logs hold ids, counts and codes only: never text, titles, file names or storage keys.
 */
export interface ReadJob {
  organizationId: string;
  materialId: string;
  claimToken: string;
  attempt: number;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
}

export type ReadFailureCode =
  ReadFailure | "storage_unavailable" | "database_unavailable" | "internal";

export interface ReaderStore {
  claim(): Promise<ReadJob | null>;
  /** false: the claim is too old or the approval was taken back. Nothing was saved. */
  complete(job: ReadJob, pieces: readonly Piece[]): Promise<boolean>;
  fail(job: ReadJob, code: ReadFailureCode): Promise<"queued" | "failed" | null>;
  purgeRequests(batchSize: number): Promise<number>;
}

export interface ReaderLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface ReaderSummary {
  ready: number;
  failed: number;
  /** Will be tried again later. */
  postponed: number;
  /** Late results that were thrown away. */
  lost: number;
  /** Log rows older than 90 days that were deleted. */
  purged: number;
  /** false: more old rows are left; the next run goes on. */
  purgeComplete: boolean;
  stopped: "done" | "max_jobs" | "budget" | "error";
}

/** Time for one file. The database lets another worker take over after 10 minutes. */
export const JOB_TIMEOUT_MS = 120_000;
export const PURGE_BATCH = 5_000;
/** Most time for old log rows, so that a long list of them cannot stop the reading. */
export const PURGE_BUDGET_MS = 60_000;

export async function runReader(
  deps: {
    store: ReaderStore;
    /** The whole stored file. ReadError: the file is wrong; any other error: the storage. */
    readFile: (job: ReadJob, signal: AbortSignal) => Promise<Uint8Array>;
    readPieces: ReadPieces;
    log: ReaderLogger;
  },
  options: { maxJobs?: number; budgetMs?: number; jobTimeoutMs?: number; now?: () => number } = {},
): Promise<ReaderSummary> {
  const { store, readFile, readPieces, log } = deps;
  const {
    maxJobs = 20,
    budgetMs = 240_000,
    jobTimeoutMs = JOB_TIMEOUT_MS,
    now = Date.now,
  } = options;
  const end = now() + budgetMs;
  const total: ReaderSummary = {
    ready: 0,
    failed: 0,
    postponed: 0,
    lost: 0,
    purged: 0,
    purgeComplete: false,
    stopped: "done",
  };

  async function readOne(job: ReadJob) {
    const ids = { materialId: job.materialId, attempt: job.attempt };
    const failed = async (code: ReadFailureCode) => {
      const state = await store.fail(job, code);
      if (state === "failed") total.failed++;
      else if (state === "queued") total.postponed++;
      else total.lost++;
      log.warn({ ...ids, code, state }, "Assistant reader: material not read");
    };

    const signal = AbortSignal.timeout(jobTimeoutMs);
    let bytes: Uint8Array;
    try {
      bytes = await readFile(job, signal);
    } catch (error) {
      return failed(error instanceof ReadError ? error.code : "storage_unavailable");
    }
    let pieces: Piece[];
    try {
      pieces = await readPieces(bytes, job.mimeType, signal);
    } catch (error) {
      if (error instanceof ReadError) return failed(error.code);
      // Out of time: the same file would take as long again.
      return failed(signal.aborted ? "too_large" : "internal");
    }
    let saved: boolean;
    try {
      saved = await store.complete(job, pieces);
    } catch (error) {
      // Nothing was saved. Report it, so that this material does not stop the others. When the
      // database is really away, this fails too and ends the run.
      const { kind } = classifyProcessorError(error);
      return failed(kind === "permanent" ? "internal" : "database_unavailable");
    }
    if (saved) {
      total.ready++;
      log.info({ ...ids, pieces: pieces.length }, "Assistant reader: material ready");
    } else {
      total.lost++;
      log.warn(ids, "Assistant reader: the result came too late");
    }
  }

  try {
    const purgeEnd = Math.min(end, now() + PURGE_BUDGET_MS);
    while (!total.purgeComplete && now() < purgeEnd) {
      const deleted = await store.purgeRequests(PURGE_BATCH);
      total.purged += deleted;
      total.purgeComplete = deleted < PURGE_BATCH;
    }
    if (!total.purgeComplete) {
      log.warn(
        { purged: total.purged },
        "Assistant reader: old log rows are left for the next run",
      );
    }
    for (let n = 0; ; n++) {
      if (n >= maxJobs) {
        total.stopped = "max_jobs";
        break;
      }
      // Start no file that could not be finished in the time left.
      if (now() + jobTimeoutMs > end) {
        total.stopped = "budget";
        break;
      }
      const job = await store.claim();
      if (!job) break;
      await readOne(job);
    }
  } catch (error) {
    total.stopped = "error";
    const { code, sqlstate } = classifyProcessorError(error);
    log.error(
      { ...total, code, ...(sqlstate ? { sqlstate } : {}) },
      "Assistant reader: stopped by a database problem",
    );
    return total;
  }
  log.info({ ...total }, "Assistant reader: finished");
  return total;
}

/** The functions of drizzle/0059. One statement = one transaction. */
export function createPgReaderStore(pool: Pick<pg.Pool, "query">): ReaderStore {
  return {
    async claim() {
      const { rows } = await pool.query("SELECT * FROM app.claim_assistant_material()");
      const r = rows[0];
      return r
        ? {
            organizationId: r.organization_id,
            materialId: r.material_id,
            claimToken: r.claim_token,
            attempt: r.attempt,
            storageKey: r.storage_key,
            mimeType: r.mime_type,
            sizeBytes: Number(r.size_bytes),
          }
        : null;
    },
    async complete(job, pieces) {
      const { rows } = await pool.query(
        "SELECT app.complete_assistant_material($1, $2, $3, $4::jsonb) AS saved",
        [job.organizationId, job.materialId, job.claimToken, JSON.stringify(pieces)],
      );
      return rows[0].saved === true;
    },
    async fail(job, code) {
      const { rows } = await pool.query(
        "SELECT app.fail_assistant_material($1, $2, $3, $4) AS state",
        [job.organizationId, job.materialId, job.claimToken, code],
      );
      return rows[0].state;
    },
    async purgeRequests(batchSize) {
      const { rows } = await pool.query("SELECT app.purge_assistant_requests($1) AS n", [
        batchSize,
      ]);
      return rows[0].n;
    },
  };
}

/** One connection. PostgreSQL's time limit ends before the driver's. */
export function readerPoolConfig(connectionString: string): pg.PoolConfig {
  return {
    connectionString,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-assistant-reader",
    statement_timeout: 60_000,
    query_timeout: 65_000,
  };
}
