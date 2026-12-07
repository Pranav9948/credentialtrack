import pg from "pg";
import { createPgExportStore } from "../lib/report-exports/pg-store";
import {
  jsonLogger,
  runExportCleanup,
  runExportWorker,
  safeError,
  type CleanupSummary,
  type ExportBuilders,
  type ExportFileStorage,
  type Logger,
  type RunSummary,
} from "../lib/report-exports/worker";
import { EXPORT_BUILDERS } from "@/server/exports/builders";
import { exportFileStorage } from "@/server/exports/storage";
import { prepareAwsRuntime } from "./aws-runtime";

/**
 * Background report exports (Stage 12.6) - the AWS Lambda function's SOURCE for a later
 * deployment (Stage 12.10). Nothing here is deployed, scheduled or wired to AWS resources.
 *
 * It runs the SAME worker core as the local worker (src/lib/report-exports/worker.ts): claim a
 * due job in PostgreSQL (app.claim_report_export, SKIP LOCKED), build it as the requester,
 * record it with the current claim token, or fail it with a safe code (the database retries
 * temporary failures). The queue IS the report_exports table: no in-memory queue, no local
 * files. Duplicate or overlapping invocations are harmless - each job is claimed by one worker
 * at a time and a stale worker's late result is refused by the database.
 *
 * Two entry points:
 *   handler         process due jobs; event { exportId? } (optional: only that export)
 *   cleanupHandler  retention: expire due exports, delete their files, confirm each deletion
 * Each invocation is bounded: at most `maxJobs` jobs (default 5), and no job is STARTED with
 * less than `minRemainingMs` (default 90 s) of the Lambda's time left; a build stops before the
 * time runs out. One job's failure is recorded on that job and does not stop the others.
 *
 * Configuration (Stage 12.10, set by the CDK stack): DATABASE_URL (the application role, no
 * password), DB_SECRET_ARN (the password, read once from Secrets Manager), FILE_STORAGE_S3_BUCKET
 * and AWS_REGION. Missing configuration -> "not-configured" and nothing is claimed.
 *
 * LOGGING: JSON lines with ids, types, counts and codes only. Never filters, report rows, file
 * names, storage keys, the database URL or error messages.
 */

export interface HandlerDeps {
  /** One pool per Lambda container, reused by later invocations. */
  getPool: () => Pick<pg.Pool, "query" | "connect">;
  /** The export storage (S3 in Stage 12.10). */
  getStorage: () => ExportFileStorage;
  builders: ExportBuilders;
  log: Logger;
  options?: { maxJobs?: number; minRemainingMs?: number };
  /**
   * Stage 12.10: runs before anything else (in AWS: the database password from Secrets Manager
   * and the S3 storage). A failure means "not configured": nothing is claimed.
   */
  prepare?: () => Promise<unknown>;
}

async function prepared(deps: Pick<HandlerDeps, "prepare" | "log">): Promise<boolean> {
  if (!deps.prepare) return true;
  try {
    await deps.prepare();
    return true;
  } catch (error) {
    deps.log.error({ err: safeError(error) }, "Configuration error; no export was claimed");
    return false;
  }
}

export interface LambdaContext {
  getRemainingTimeInMillis?: () => number;
}

export type WorkerResult =
  RunSummary | { stoppedBecause: "not-configured" | "no-builders"; claimed: 0 };

export { jsonLogger };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The only event field read: an optional export id (anything else is ignored). */
export function exportIdFromEvent(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const id = (event as { exportId?: unknown }).exportId;
  return typeof id === "string" && UUID.test(id) ? id.toLowerCase() : undefined;
}

function configure(deps: HandlerDeps) {
  try {
    return { pool: deps.getPool(), storage: deps.getStorage() };
  } catch (error) {
    deps.log.error({ err: safeError(error) }, "Configuration error; no export was claimed");
    return null;
  }
}

/** Builds the job handler from its dependencies (tests inject their own). */
export function createHandler(deps: HandlerDeps) {
  return async (event: unknown, context?: LambdaContext): Promise<WorkerResult> => {
    if (Object.keys(deps.builders).length === 0) {
      deps.log.warn({}, "No export builders are registered; nothing was claimed");
      return { stoppedBecause: "no-builders", claimed: 0 };
    }
    if (!(await prepared(deps))) return { stoppedBecause: "not-configured", claimed: 0 };
    const configured = configure(deps);
    if (!configured) return { stoppedBecause: "not-configured", claimed: 0 };
    return runExportWorker(
      {
        store: createPgExportStore(configured.pool),
        storage: configured.storage,
        builders: deps.builders,
        log: deps.log,
      },
      {
        maxJobs: deps.options?.maxJobs ?? 5,
        minRemainingMs: deps.options?.minRemainingMs ?? 90_000,
        remainingMs: context?.getRemainingTimeInMillis?.bind(context),
        exportId: exportIdFromEvent(event),
      },
    );
  };
}

/** Builds the clean-up handler (retention) from its dependencies. */
export function createCleanupHandler(deps: Omit<HandlerDeps, "builders">) {
  return async (): Promise<CleanupSummary | { stoppedBecause: "not-configured" }> => {
    if (!(await prepared(deps))) return { stoppedBecause: "not-configured" };
    const configured = configure({ ...deps, builders: {} });
    if (!configured) return { stoppedBecause: "not-configured" };
    return runExportCleanup({
      store: createPgExportStore(configured.pool),
      storage: configured.storage,
      log: deps.log,
    });
  };
}

/** Pool settings for the Lambda: one connection, short timeouts, its own application name. */
export function lambdaPoolConfig(connectionString: string): pg.PoolConfig {
  return {
    connectionString,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-export-worker",
    statement_timeout: 60_000,
    idle_in_transaction_session_timeout: 60_000,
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

/**
 * The export storage after prepareAwsRuntime() ran: the "exports" area of the S3 bucket (no
 * link signer). Throws when the runtime was not prepared (nothing is claimed then).
 */
let awsStorage: ExportFileStorage | undefined;
export function defaultStorage(): ExportFileStorage {
  if (!awsStorage) throw new Error("Export storage for the Lambda worker is not configured");
  return awsStorage;
}

async function prepareDefault(): Promise<void> {
  awsStorage = exportFileStorage(await prepareAwsRuntime());
}

/**
 * The AWS Lambda entry points (Stage 12.10): every registered builder (12.5 CSV, 12.7 PDF, 12.8
 * evidence packs), the S3 "exports" area, the application role (password from Secrets Manager).
 */
export const handler = createHandler({
  getPool: () => defaultPool(),
  getStorage: defaultStorage,
  builders: EXPORT_BUILDERS,
  log: jsonLogger(),
  prepare: prepareDefault,
});
export const cleanupHandler = createCleanupHandler({
  getPool: () => defaultPool(),
  getStorage: defaultStorage,
  log: jsonLogger(),
  prepare: prepareDefault,
});
