/**
 * The LOCAL report-export worker process (Stage 12.6) for development and testing:
 *
 *   npm run exports:worker                 keep running (a pass every 5 s; Ctrl+C to stop)
 *   npm run exports:worker -- --once       one pass, then exit
 *
 * It runs the SAME worker core as the AWS Lambda (src/lib/report-exports/worker.ts) with the
 * same builder registry as the web process, the existing storage abstraction (local driver) and
 * DATABASE_URL from .env.local. The database is the queue: jobs are claimed with
 * FOR UPDATE SKIP LOCKED, so this process, the web process and other workers never process the
 * same job. Graceful shutdown: on Ctrl+C / SIGTERM the current job finishes, no new job is
 * claimed, the pool is closed. A second Ctrl+C exits at once (the job's lease then lets another
 * worker take it over after 10 minutes).
 *
 * Refuses to run in production, against a non-local database, or without local storage
 * (./worker-options.mts). Logs JSON lines with ids, counts and codes only.
 */
import pg from "pg";
import { createPgExportStore } from "@/lib/report-exports/pg-store";
import { jsonLogger, runExportCleanup, runExportWorker } from "@/lib/report-exports/worker";
import { EXPORT_BUILDERS } from "@/server/exports/builders";
import { exportFileStorage } from "@/server/exports/storage";
import { resolveFileStorage } from "@/server/storage/config";
import { USAGE, assertLocalSetup, parseWorkerArgs } from "./worker-options.mts";

const CLEANUP_EVERY_MS = 10 * 60_000;
const log = jsonLogger();

async function main(): Promise<number> {
  let options;
  let url;
  try {
    options = parseWorkerArgs(process.argv.slice(2));
    url = assertLocalSetup(process.env);
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const storage = resolveFileStorage();
  if (storage.status !== "ready") {
    console.error("Local file storage is not configured correctly (see .env.local).");
    return 2;
  }

  const pool = new pg.Pool({
    connectionString: url,
    max: 2,
    application_name: "credentialtrack-local-export-worker",
    connectionTimeoutMillis: 5_000,
    idle_in_transaction_session_timeout: 60_000,
  });
  pool.on("error", () => {});
  const deps = {
    store: createPgExportStore(pool),
    storage: exportFileStorage(storage.storage),
    builders: EXPORT_BUILDERS,
    log,
  };

  const shutdown = new AbortController();
  let signals = 0;
  const onSignal = () => {
    signals++;
    if (signals > 1) process.exit(130);
    log.info({}, "Stopping after the current job (press Ctrl+C again to exit now)");
    shutdown.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const types = Object.keys(EXPORT_BUILDERS);
  log.info({ builders: types, once: options.once }, "Local export worker started");
  if (types.length === 0)
    log.warn({}, "No export builders are registered yet; no job will be claimed");

  let lastCleanup = 0;
  try {
    for (;;) {
      await runExportWorker(deps, { maxJobs: 10, signal: shutdown.signal });
      if (
        options.cleanup &&
        Date.now() - lastCleanup >= CLEANUP_EVERY_MS &&
        !shutdown.signal.aborted
      ) {
        lastCleanup = Date.now();
        await runExportCleanup(deps);
      }
      if (options.once || shutdown.signal.aborted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.intervalSeconds * 1000);
        shutdown.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (shutdown.signal.aborted) break;
    }
  } finally {
    await pool.end();
  }
  log.info({}, "Local export worker stopped");
  return 0;
}

process.exitCode = await main();
