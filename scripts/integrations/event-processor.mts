/**
 * The LOCAL integration event processor (Stage 13.5) for development and testing:
 *
 *   npm run integrations:processor -- --once     one run (until idle or the time budget)
 *   npm run integrations:processor -- --loop     a run every 5 s until Ctrl+C
 *   npm run integrations:processor -- --cleanup  one retention clean-up, no events (13.6 Gate 5)
 *
 * It runs the SAME processor core as the future processor Lambda (Stage 13.8):
 * src/server/integrations/processor/worker.ts. The database is the queue: events are claimed
 * with FOR UPDATE SKIP LOCKED, a claim token and a lease, so several workers never process the
 * same event. Graceful shutdown: on Ctrl+C / SIGTERM the current event finishes, no new event
 * is claimed, the pool is closed. A second Ctrl+C exits at once (the event's lease then returns
 * it to the queue after 10 minutes).
 *
 * Refuses to run in production, against a non-local database, or as any role other than
 * credentialtrack_integration_processor. Logs JSON lines with ids, counts and codes only.
 */
import pg from "pg";
import { jsonLogger } from "@/lib/report-exports/worker";
import {
  PROCESSOR_USAGE,
  localProcessorDatabaseUrl,
  parseProcessorArgs,
  runRetentionCleanup,
} from "@/server/integrations/processor/local";
import { ProcessorRoleError, createPgProcessorStore } from "@/server/integrations/processor/store";
import { runEventProcessor } from "@/server/integrations/processor/worker";

const log = jsonLogger();

async function main(): Promise<number> {
  let options;
  let url;
  try {
    options = parseProcessorArgs(process.argv.slice(2));
    url = localProcessorDatabaseUrl(process.env);
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${PROCESSOR_USAGE}`);
    return 2;
  }

  const pool = new pg.Pool({
    connectionString: url,
    max: 2, // the processor role allows 2 connections
    application_name: "credentialtrack-local-event-processor",
    connectionTimeoutMillis: 5_000,
    idle_in_transaction_session_timeout: 60_000,
    statement_timeout: 30_000,
  });
  pool.on("error", () => {});
  const store = createPgProcessorStore(pool);

  if ("cleanup" in options) {
    // One statement: Ctrl+C ends the process and PostgreSQL saves all of it or nothing.
    try {
      return (await runRetentionCleanup({ store, log })) ? 0 : 1;
    } catch (error) {
      if (!(error instanceof ProcessorRoleError)) throw error;
      log.error({}, error.message);
      return 2;
    } finally {
      await pool.end();
    }
  }

  const shutdown = new AbortController();
  let signals = 0;
  const onSignal = () => {
    signals++;
    if (signals > 1) process.exit(130);
    log.info({}, "Stopping after the current event (press Ctrl+C again to exit now)");
    shutdown.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  log.info({ once: options.once }, "Local event processor started");
  let code = 0;
  try {
    for (;;) {
      await runEventProcessor({ store, log }, { signal: shutdown.signal });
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
  } catch (error) {
    if (!(error instanceof ProcessorRoleError)) throw error;
    log.error({}, error.message);
    code = 2;
  } finally {
    await pool.end();
  }
  log.info({}, "Local event processor stopped");
  return code;
}

process.exitCode = await main();
