import pg from "pg";
import { safeErrorInfo } from "@/server/integrations/api/errors";
import { runRetentionCleanup } from "@/server/integrations/processor/local";
import {
  createPgProcessorStore,
  type CleanupStore,
  type ProcessorStore,
} from "@/server/integrations/processor/store";
import {
  DEFAULT_BUDGET_MS,
  runEventProcessor,
  type ProcessorLogger,
  type ProcessorRunSummary,
} from "@/server/integrations/processor/worker";
import { logger } from "@/server/log/logger";
import { AwsConfigError, loadDatabasePassword } from "./aws-runtime";

/**
 * The event processor's two Lambdas (Stage 13.8). EventBridge starts them; nothing else can.
 *
 *   handler         every minute: processes due events until none is left or the time is used
 *   cleanupHandler  every hour:   one retention clean-up for all organizations
 *
 * Both run the same code as the local command. The database is the queue, so a run that fails or
 * is cut off loses nothing: the next run goes on, and an event in work returns after its lease.
 *
 * Settings: DATABASE_URL (the processor role, without a password) and DB_SECRET_ARN (its password).
 * The role allows two connections: one for each of the two functions.
 *
 * A run that could not do its work ends with an error with a fixed text, so that AWS counts it as
 * failed. Failed single events are not such a case: they are recorded in the database.
 */
type Env = Record<string, string | undefined>;

export interface LambdaContext {
  getRemainingTimeInMillis?: () => number;
}

/** Time kept free at the end, for the last event and for recording its failure. */
export const END_MARGIN_MS = 60_000;

interface Deps<S> {
  getStore: () => Promise<S>;
  log: ProcessorLogger;
}

async function started<S>({ getStore, log }: Deps<S>): Promise<S> {
  try {
    return await getStore();
  } catch (error) {
    log.error(
      error instanceof AwsConfigError
        ? { code: error.code }
        : { code: "startup_failed", ...safeErrorInfo(error) },
      "The event processor cannot start",
    );
    // AWS writes a thrown error to the log, so the original one never leaves.
    throw new Error("The event processor cannot start");
  }
}

export function createProcessorHandler(deps: Deps<ProcessorStore>) {
  return async (_event?: unknown, context?: LambdaContext): Promise<ProcessorRunSummary> => {
    const store = await started(deps);
    const left = context?.getRemainingTimeInMillis?.() ?? DEFAULT_BUDGET_MS + END_MARGIN_MS;
    const summary = await runEventProcessor(
      { store, log: deps.log },
      { budgetMs: Math.max(0, Math.min(DEFAULT_BUDGET_MS, left - END_MARGIN_MS)) },
    );
    if (summary.stopped === "claim_error") throw new Error("The event queue could not be read");
    return summary;
  };
}

export function createCleanupHandler(deps: Deps<CleanupStore>) {
  return async (): Promise<void> => {
    const store = await started(deps);
    if (!(await runRetentionCleanup({ store, log: deps.log }))) {
      throw new Error("The retention clean-up failed");
    }
  };
}

/** One connection. The time limit inside PostgreSQL ends first, then the one of the driver. */
export function processorPoolConfig(connectionString: string, limitMs: number): pg.PoolConfig {
  return {
    connectionString,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-event-processor",
    idle_in_transaction_session_timeout: 60_000,
    statement_timeout: limitMs,
    query_timeout: limitMs + 5_000,
  };
}

async function startStore(env: Env, limitMs: number) {
  if (!env.DATABASE_URL) throw new AwsConfigError("DATABASE_URL", "DATABASE_URL is not set");
  await loadDatabasePassword(env);
  const pool = new pg.Pool(processorPoolConfig(env.DATABASE_URL, limitMs));
  pool.on("error", () => {}); // a dropped idle connection must not crash the container
  return createPgProcessorStore(pool);
}

/** One store per container. A failed start is tried again on the next run. */
function shareStore(limitMs: number) {
  let shared: ReturnType<typeof startStore> | undefined;
  return () =>
    (shared ??= startStore(process.env, limitMs).catch((error: unknown) => {
      shared = undefined;
      throw error;
    }));
}

const log = logger.child({ component: "event-processor" });
export const handler = createProcessorHandler({ getStore: shareStore(30_000), log });
export const cleanupHandler = createCleanupHandler({ getStore: shareStore(240_000), log });
