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

export interface ProcessorCommandOptions {
  /** One run (until idle or the budget), then exit. */
  once: boolean;
  /** Seconds between runs while looping. */
  intervalSeconds: number;
}

export const PROCESSOR_USAGE = `Usage: npm run integrations:processor -- (--once | --loop) [--interval=<seconds 1-300>]

Processes queued integration events (webhooks) with the shared processor core, using
INTEGRATIONS_PROCESSOR_DATABASE_URL (the credentialtrack_integration_processor role) from
.env.local. --once: one run, then exit. --loop: a run every --interval seconds (default 5) until
Ctrl+C; the current event finishes first.`;

export function parseProcessorArgs(argv: readonly string[]): ProcessorCommandOptions {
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
  if (!mode) throw new Error("Choose --once or --loop");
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
