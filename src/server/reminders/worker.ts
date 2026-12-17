import type pg from "pg";
import { classifyProcessorError } from "@/server/integrations/processor/classify";

/**
 * The reminder job (Stage 15), shared by the Lambda (src/lambda/reminders.ts) and the local command
 * (scripts/reminders/run.mts).
 *
 * PostgreSQL decides everything: app.create_due_reminders (drizzle/0058) finds what is due from the
 * dates, creates each reminder at most once, and writes the audit entries in the same transaction.
 * This code only repeats the call until nothing is left.
 *
 * FAILURES: every call is its own transaction, so a failed one leaves nothing half-done and can
 * always be repeated. Short database problems are tried again here; after that the run fails and
 * the next scheduled run makes up for it. Logs hold counts and codes only.
 */
export interface ReminderCounts {
  /** Due reminders this call looked at. */
  checked: number;
  created: number;
  certificateExpiry: number;
  cohortEnding: number;
  /** Not created because of another change at the same moment; due again in the next run. */
  skipped: number;
}

export interface ReminderStore {
  createBatch(batchSize: number): Promise<ReminderCounts>;
}

export interface ReminderLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface ReminderOptions {
  /** 1 to 1000; the database refuses anything else. */
  batchSize?: number;
  maxBatches?: number;
  /** Start no further call after this time. */
  budgetMs?: number;
  /** Waiting times before the second, third, ... try of one call. */
  retryDelaysMs?: readonly number[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ReminderSummary extends ReminderCounts {
  batches: number;
  retries: number;
  /** done: nothing left. Everything else: the next run goes on, except after an error. */
  stopped: "done" | "skipped" | "max_batches" | "budget" | "error";
}

export const DEFAULT_BATCH_SIZE = 500;
export const DEFAULT_MAX_BATCHES = 100;
export const DEFAULT_BUDGET_MS = 90_000;
export const RETRY_DELAYS_MS = [1_000, 5_000] as const;

const COUNTS = ["checked", "created", "certificateExpiry", "cohortEnding", "skipped"] as const;

/** Runs until nothing is due. Never throws for a database error: see `stopped`. */
export async function runReminders(
  { store, log }: { store: ReminderStore; log: ReminderLogger },
  options: ReminderOptions = {},
): Promise<ReminderSummary> {
  const {
    batchSize = DEFAULT_BATCH_SIZE,
    maxBatches = DEFAULT_MAX_BATCHES,
    budgetMs = DEFAULT_BUDGET_MS,
    retryDelaysMs = RETRY_DELAYS_MS,
    now = Date.now,
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options;
  const end = now() + budgetMs;
  const total: ReminderSummary = {
    checked: 0,
    created: 0,
    certificateExpiry: 0,
    cohortEnding: 0,
    skipped: 0,
    batches: 0,
    retries: 0,
    stopped: "done",
  };
  const finish = (stopped: ReminderSummary["stopped"]) => {
    total.stopped = stopped;
    if (stopped === "done") log.info({ ...total }, "Reminders created");
    else log.warn({ ...total }, "Reminders: the next run goes on");
    return total;
  };

  for (let tries = 0; ;) {
    if (now() >= end) return finish("budget");
    let counts: ReminderCounts;
    try {
      counts = await store.createBatch(batchSize);
    } catch (error) {
      const { kind, code, sqlstate } = classifyProcessorError(error);
      const fields = sqlstate ? { code, sqlstate } : { code };
      // "internal": unknown, e.g. a missing right or function. Trying again would not help.
      const delay = kind === "retryable" && code !== "internal" ? retryDelaysMs[tries] : undefined;
      if (delay === undefined || now() + delay >= end) {
        total.stopped = "error";
        log.error({ ...total, ...fields }, "Reminders failed; what was created before is kept");
        return total;
      }
      tries++;
      total.retries++;
      log.warn({ ...fields, attempt: tries }, "Reminders: database problem, trying again");
      await sleep(delay);
      continue;
    }
    tries = 0;
    total.batches++;
    for (const name of COUNTS) total[name] += counts[name];
    // Skipped ones come first in the next call. Go on only while new reminders are created too.
    if (counts.skipped > 0 && (counts.checked < batchSize || counts.created === 0)) {
      return finish("skipped");
    }
    if (counts.checked < batchSize) return finish("done");
    if (total.batches >= maxBatches) return finish("max_batches");
  }
}

/** The counts of one row; anything unexpected is an error (exported for tests). */
export function toReminderCounts(row: unknown): ReminderCounts {
  const r = (row ?? {}) as Record<string, unknown>;
  const n = (name: string) => {
    const value = r[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error("Unexpected result of app.create_due_reminders");
    }
    return value;
  };
  return {
    checked: n("checked"),
    created: n("created"),
    certificateExpiry: n("certificate_expiry"),
    cohortEnding: n("cohort_ending"),
    skipped: n("skipped"),
  };
}

/** One statement = one transaction. */
export function createPgReminderStore(pool: Pick<pg.Pool, "query">): ReminderStore {
  return {
    async createBatch(batchSize) {
      const { rows } = await pool.query("SELECT * FROM app.create_due_reminders($1)", [batchSize]);
      return toReminderCounts(rows[0]);
    },
  };
}

/** One connection. PostgreSQL's time limit ends before the driver's. */
export function reminderPoolConfig(connectionString: string): pg.PoolConfig {
  return {
    connectionString,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-reminders",
    statement_timeout: 60_000,
    query_timeout: 65_000,
  };
}
