import pg from "pg";

/**
 * Scheduled certificate expiry processing (Stage 11.8) - the AWS Lambda function.
 *
 * WHAT it does: asks PostgreSQL to flag, in batches, every valid certificate that has crossed an
 * expiry threshold not processed yet (expiring within 90 / 60 / 30 days, expired) across all
 * organizations - app.flag_certificate_expiry (drizzle/0032). The DATABASE decides everything
 * with its own clock: which certificates, which threshold (the narrowest that applies), the
 * days remaining, and the audit event (certificate.expiring_soon / certificate.expired) written
 * in the same statement as the flag. Revoked certificates and certificates without an expiry
 * date are never flagged.
 *
 * SAFE TO REPEAT: each (certificate, threshold) is flagged at most once (primary key + ON
 * CONFLICT DO NOTHING; the audit event only for rows actually inserted), so retries, overlapping
 * runs and repeated schedules never create duplicates. Each batch is its own transaction: if a
 * batch fails, the batches before it stay committed, the failed one rolls back completely, and
 * the next run continues where this one stopped.
 *
 * TRIGGER (Stage 9.8, not wired here): an EventBridge schedule (e.g. daily). The event's content
 * is ignored. The function connects with DATABASE_URL (the application role; production
 * credentials and networking are Stage 9.8).
 *
 * LOGGING: structured JSON lines with counts only. Never personal data, certificate numbers or
 * codes, the database URL, or error messages (which can contain connection details) - errors
 * are logged by name and PostgreSQL error code only.
 *
 * The handler logic (runExpiryFlagging) is independent of AWS and of pg: it talks to an
 * ExpiryStore, so tests can drive it with a fake store or the real test database.
 */

export interface BatchCounts {
  flagged: number;
  expiring90: number;
  expiring60: number;
  expiring30: number;
  expired: number;
}

/** One call of app.flag_certificate_expiry. */
export interface ExpiryStore {
  flagBatch(batchSize: number): Promise<BatchCounts>;
}

export interface Logger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface RunOptions {
  /** Certificates per batch (1..1000; the database refuses anything else). Default 500. */
  batchSize?: number;
  /** Stop after this many batches even if more remain (the next run continues). Default 100. */
  maxBatches?: number;
  /** Milliseconds left before the Lambda times out (context.getRemainingTimeInMillis). */
  remainingMs?: () => number;
  /** Do not START a batch with less time than this left. Default 15 s. */
  minRemainingMs?: number;
}

export interface RunSummary {
  /** complete: nothing left to flag now. incomplete: stopped early (the next run continues). */
  status: "complete" | "incomplete";
  stoppedBecause: "done" | "max-batches" | "time" | "error";
  batches: number;
  totals: BatchCounts;
}

export const DEFAULT_BATCH_SIZE = 500;
export const DEFAULT_MAX_BATCHES = 100;
export const DEFAULT_MIN_REMAINING_MS = 15_000;

/** Raised when a batch fails; carries what was already committed (for the log and retries). */
export class ExpiryRunError extends Error {
  constructor(
    readonly summary: RunSummary,
    options: { cause: unknown },
  ) {
    super("Certificate expiry processing failed", options);
    this.name = "ExpiryRunError";
  }
}

const zero = (): BatchCounts => ({
  flagged: 0,
  expiring90: 0,
  expiring60: 0,
  expiring30: 0,
  expired: 0,
});

/** What may be logged about an error: its name and PostgreSQL/Node code - never the message. */
export function safeError(error: unknown): { name: string; code?: string } {
  const name = error instanceof Error ? error.name : "unknown";
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code: unknown }).code)
      : undefined;
  return code && /^[A-Z0-9_]{1,32}$/i.test(code) ? { name, code } : { name };
}

/**
 * Runs batches until nothing is left, the batch limit is reached or time runs short. A failing
 * batch stops the run: the error is logged (safely) and thrown as ExpiryRunError, so the Lambda
 * invocation fails and is retried; committed batches are kept.
 */
export async function runExpiryFlagging(
  store: ExpiryStore,
  log: Logger,
  options: RunOptions = {},
): Promise<RunSummary> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? DEFAULT_MAX_BATCHES;
  const minRemaining = options.minRemainingMs ?? DEFAULT_MIN_REMAINING_MS;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new RangeError("batchSize must be an integer between 1 and 1000");
  }
  if (!Number.isInteger(maxBatches) || maxBatches < 1) {
    throw new RangeError("maxBatches must be a positive integer");
  }
  const totals = zero();
  let batches = 0;
  const summary = (
    status: RunSummary["status"],
    stoppedBecause: RunSummary["stoppedBecause"],
  ): RunSummary => ({ status, stoppedBecause, batches, totals: { ...totals } });

  for (;;) {
    if (options.remainingMs && options.remainingMs() < minRemaining) {
      const s = summary("incomplete", "time");
      log.warn({ ...s }, "Stopped early: not enough time left; the next run continues");
      return s;
    }
    let counts: BatchCounts;
    try {
      counts = await store.flagBatch(batchSize);
    } catch (error) {
      const s = summary("incomplete", "error");
      log.error(
        { batch: batches + 1, ...s, err: safeError(error) },
        "Batch failed; earlier batches are kept and the invocation will be retried",
      );
      throw new ExpiryRunError(s, { cause: error });
    }
    batches++;
    for (const k of Object.keys(totals) as (keyof BatchCounts)[]) totals[k] += counts[k];
    log.info({ batch: batches, ...counts }, "Batch processed");
    if (counts.flagged < batchSize) {
      const s = summary("complete", "done");
      log.info({ ...s }, "Certificate expiry processing complete");
      return s;
    }
    if (batches >= maxBatches) {
      const s = summary("incomplete", "max-batches");
      log.warn({ ...s }, "Stopped at the batch limit; the next run continues");
      return s;
    }
  }
}

// ------------------------------------------------------------------------- PostgreSQL store

interface FlagRow {
  flagged: number;
  expiring_90: number;
  expiring_60: number;
  expiring_30: number;
  expired: number;
}

/** A count from the database: a non-negative integer, or an error (pure; exported for tests). */
export function toBatchCounts(row: unknown): BatchCounts {
  if (typeof row !== "object" || row === null) throw new Error("Unexpected result");
  const r = row as Partial<Record<keyof FlagRow, unknown>>;
  const n = (v: unknown) => {
    const x = Number(v);
    if (!Number.isSafeInteger(x) || x < 0) throw new Error("Unexpected result");
    return x;
  };
  const counts = {
    flagged: n(r.flagged),
    expiring90: n(r.expiring_90),
    expiring60: n(r.expiring_60),
    expiring30: n(r.expiring_30),
    expired: n(r.expired),
  };
  if (
    counts.expiring90 + counts.expiring60 + counts.expiring30 + counts.expired !==
    counts.flagged
  ) {
    throw new Error("Unexpected result");
  }
  return counts;
}

/** The store over a pg pool: each batch is ONE statement = one transaction (READ COMMITTED). */
export function createPgExpiryStore(pool: Pick<pg.Pool, "query">): ExpiryStore {
  return {
    async flagBatch(batchSize) {
      const result = await pool.query("SELECT * FROM app.flag_certificate_expiry($1)", [batchSize]);
      if (result.rows.length !== 1) throw new Error("Unexpected result");
      return toBatchCounts(result.rows[0]);
    },
  };
}

/** Pool settings for the Lambda: one connection, short timeouts, its own application name. */
export function lambdaPoolConfig(connectionString: string): pg.PoolConfig {
  return {
    connectionString,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-expiry-job",
    statement_timeout: 60_000,
    idle_in_transaction_session_timeout: 15_000,
  };
}

/** Structured JSON lines to stdout (CloudWatch). */
export function jsonLogger(write: (line: string) => void = (l) => console.log(l)): Logger {
  const emit = (level: string) => (fields: Record<string, unknown>, message: string) =>
    write(JSON.stringify({ level, time: new Date().toISOString(), msg: message, ...fields }));
  return { info: emit("info"), warn: emit("warn"), error: emit("error") };
}

// --------------------------------------------------------------------------------- handler

export interface HandlerDeps {
  /** The pool (created once per Lambda container and reused by later invocations). */
  getPool: () => Pick<pg.Pool, "query">;
  log: Logger;
  options?: Omit<RunOptions, "remainingMs">;
}

/** Builds the Lambda handler from its dependencies (tests inject their own). */
export function createHandler(deps: HandlerDeps) {
  return async (
    _event: unknown,
    context?: { getRemainingTimeInMillis?: () => number },
  ): Promise<RunSummary> => {
    let pool: Pick<pg.Pool, "query">;
    try {
      pool = deps.getPool();
    } catch (error) {
      deps.log.error({ err: safeError(error) }, "Configuration error");
      throw error;
    }
    return runExpiryFlagging(createPgExpiryStore(pool), deps.log, {
      ...deps.options,
      remainingMs: context?.getRemainingTimeInMillis?.bind(context),
    });
  };
}

let sharedPool: pg.Pool | undefined;

/** DATABASE_URL -> one pool per container. Missing configuration is a clear error (no URL logged). */
export function defaultPool(env: Record<string, string | undefined> = process.env): pg.Pool {
  if (!sharedPool) {
    const url = env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    sharedPool = new pg.Pool(lambdaPoolConfig(url));
    // A dropped idle connection must not crash the container; the next query reconnects.
    sharedPool.on("error", () => {});
  }
  return sharedPool;
}

/** The AWS Lambda entry point (wired to an EventBridge schedule in Stage 9.8). */
export const handler = createHandler({ getPool: () => defaultPool(), log: jsonLogger() });
