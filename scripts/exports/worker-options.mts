/**
 * The local export worker's options and safety checks (Stage 12.6) - pure functions, tested in
 * tests/scripts/export-worker-options.test.ts.
 *
 * The local worker is a DEVELOPMENT tool: it refuses to run in production, against a database
 * that is not on this machine (or the docker-compose "db" service), or with storage other than
 * the local disk - so it can never process real (production) jobs by accident.
 */

export interface WorkerOptions {
  /** One pass, then exit (scripts, tests). */
  once: boolean;
  /** Seconds between passes while running. */
  intervalSeconds: number;
  /** Run the retention clean-up (expire, delete files) - at most every 10 minutes. */
  cleanup: boolean;
}

export const USAGE = `Usage: npm run exports:worker -- [--once] [--interval=<seconds 1-300>] [--no-cleanup]

Processes queued report exports with the shared worker core (the same code as the Lambda),
using DATABASE_URL and the local file storage from .env.local. Stop with Ctrl+C: the current job
finishes, then the worker exits.`;

export function parseWorkerArgs(argv: readonly string[]): WorkerOptions {
  const options: WorkerOptions = { once: false, intervalSeconds: 5, cleanup: true };
  for (const arg of argv) {
    if (arg === "--once") options.once = true;
    else if (arg === "--no-cleanup") options.cleanup = false;
    else if (arg.startsWith("--interval=")) {
      const value = arg.slice("--interval=".length);
      const n = /^[0-9]{1,3}$/.test(value) ? Number(value) : NaN;
      if (!(n >= 1 && n <= 300))
        throw new Error("--interval must be a whole number of seconds from 1 to 300");
      options.intervalSeconds = n;
    } else {
      throw new Error(`Unknown option: ${arg.slice(0, 40)}`);
    }
  }
  return options;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "db"]);

/**
 * Throws (with a message that never contains the URL or its password) unless this is a local
 * development setup: not production, a database on this machine, local file storage.
 */
export function assertLocalSetup(env: Record<string, string | undefined>): string {
  if (env.NODE_ENV === "production") {
    throw new Error("The local export worker does not run with NODE_ENV=production");
  }
  const url = env.DATABASE_URL ?? "";
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    throw new Error("DATABASE_URL is missing or not a valid postgres:// URL");
  }
  if (!/^postgres(ql)?:$/.test(new URL(url).protocol)) {
    throw new Error("DATABASE_URL must be a postgres:// URL");
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error("The local export worker only connects to a database on this machine");
  }
  if ((env.FILE_STORAGE_DRIVER ?? "").trim() !== "local") {
    throw new Error("The local export worker needs FILE_STORAGE_DRIVER=local");
  }
  return url;
}
