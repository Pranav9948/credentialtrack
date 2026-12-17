import { classifyProcessorError } from "./classify";
import { CLEANUP_BATCH_LIMIT, ProcessorRoleError, type CleanupStore } from "./store";
import type { ProcessorLogger } from "./worker";

/**
 * Stage 13.5 - settings of the LOCAL event processor command (npm run integrations:processor).
 * In AWS the same worker core runs in the processor Lambda (Stage 13.8).
 *
 * The local command is a DEVELOPMENT tool. It refuses to run:
 *  - in production (NODE_ENV=production);
 *  - without INTEGRATIONS_PROCESSOR_DATABASE_URL: a connection AS
 *    `credentialtrack_integration_processor` (give the role a local password with
 *    CT_INTEGRATION_PROCESSOR_DB_PASSWORD + npm run db:bootstrap; it allows 2 connections);
 *  - against a database that is not on this machine.
 * The role itself is checked on every connection by the store (any other role is refused), so
 * the web app's DATABASE_URL can never be used to process events. Error messages never contain
 * the URL or its password.
 */

type Env = Record<string, string | undefined>;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "db"]);

/** --cleanup: one retention clean-up instead of processing events (Stage 13.6 Gate 5). */
export interface CleanupCommandOptions {
  cleanup: true;
}

export interface ProcessorCommandOptions {
  /** One run (until idle or the budget), then exit. */
  once: boolean;
  /** Seconds between runs while looping. */
  intervalSeconds: number;
}

export const PROCESSOR_USAGE = `Usage: npm run integrations:processor -- (--once | --loop) [--interval=<seconds 1-300>]
       npm run integrations:processor -- --cleanup

Processes queued integration events (webhooks) with the shared processor core, using
INTEGRATIONS_PROCESSOR_DATABASE_URL (the credentialtrack_integration_processor role) from
.env.local. --once: one run, then exit. --loop: a run every --interval seconds (default 5) until
Ctrl+C; the current event finishes first.

--cleanup: processes no events. Runs the retention clean-up ONCE, for ALL organizations in the
database, then exits. It permanently removes event payloads (30 days after the event finished),
events (after 180 days), expired API idempotency keys and expired signing secrets. Prints counts
only. Cannot be combined with another option.`;

export function parseProcessorArgs(
  argv: readonly string[],
): ProcessorCommandOptions | CleanupCommandOptions {
  if (argv.includes("--cleanup")) {
    if (argv.length > 1) throw new Error("--cleanup cannot be combined with another option");
    return { cleanup: true };
  }
  let mode: "once" | "loop" | undefined;
  let intervalSeconds = 5;
  for (const arg of argv) {
    if (arg === "--once" || arg === "--loop") {
      const next = arg === "--once" ? "once" : "loop";
      if (mode && mode !== next) throw new Error("Use either --once or --loop, not both");
      mode = next;
    } else if (arg.startsWith("--interval=")) {
      const value = arg.slice("--interval=".length);
      const n = /^[0-9]{1,3}$/.test(value) ? Number(value) : NaN;
      if (!(n >= 1 && n <= 300)) {
        throw new Error("--interval must be a whole number of seconds from 1 to 300");
      }
      intervalSeconds = n;
    } else {
      throw new Error(`Unknown option: ${arg.slice(0, 40)}`);
    }
  }
  if (!mode) throw new Error("Choose --once or --loop, or --cleanup");
  return { once: mode === "once", intervalSeconds };
}

/** Returns the processor database URL, or throws a message without the URL in it. */
export function localProcessorDatabaseUrl(env: Env): string {
  if (env.NODE_ENV === "production") {
    throw new Error("The local event processor does not run with NODE_ENV=production");
  }
  const url = env.INTEGRATIONS_PROCESSOR_DATABASE_URL?.trim() ?? "";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(
      "INTEGRATIONS_PROCESSOR_DATABASE_URL is missing or not a valid postgres:// URL",
    );
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
    throw new Error("INTEGRATIONS_PROCESSOR_DATABASE_URL must be a postgres:// URL");
  }
  if (!LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("The local event processor only connects to a database on this machine");
  }
  return url;
}

/**
 * One retention clean-up with a counts-only report. Returns false when it failed. The SQL function
 * decides what is old enough; nothing here repeats, widens or retries it.
 */
export async function runRetentionCleanup(deps: {
  store: CleanupStore;
  log: ProcessorLogger;
}): Promise<boolean> {
  let counts;
  try {
    counts = await deps.store.cleanup();
  } catch (error) {
    if (error instanceof ProcessorRoleError) throw error; // configuration: stop loudly
    const { code, sqlstate } = classifyProcessorError(error);
    deps.log.error(
      sqlstate ? { code, sqlstate } : { code },
      "Retention clean-up failed or could not be confirmed. It can be run again safely",
    );
    return false;
  }
  deps.log.info({ ...counts }, "Retention clean-up finished");
  // Only these two have a batch limit in the SQL function; keys and secrets are never left over.
  const atLimit = (["payloadsPurged", "eventsDeleted"] as const).filter(
    (name) => counts[name] >= CLEANUP_BATCH_LIMIT,
  );
  if (atLimit.length > 0) {
    deps.log.warn(
      { batchLimit: CLEANUP_BATCH_LIMIT, atLimit },
      "Batch limit reached: more records may be waiting. Run the clean-up again",
    );
  }
  return true;
}
