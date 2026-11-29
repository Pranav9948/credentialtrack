import "server-only";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";
import type { Logger } from "pino";
import { getDatabasePoolMax, getDatabaseUrl } from "@/server/env";
import { logger as rootLogger } from "@/server/log/logger";
import * as schema from "./schema";

/**
 * Runtime database connection (APP role only - see getDatabaseUrl()).
 *
 * One connection pool per server process. In development, Next.js reloads modules on
 * every change, so the pool is kept on globalThis to avoid opening new connections each time.
 *
 * Shutdown: `next start` stops accepting requests on SIGTERM/SIGINT, waits for requests in
 * progress, then exits; PostgreSQL closes the connections. There is deliberately NO custom
 * signal handler here - closing the pool earlier would break requests that are still finishing.
 * closeDb() is for tests and scripts.
 */
type Database = NodePgDatabase<typeof schema> & { $client: Pool };

/** Longest any single statement may run (server-side; error 57014 -> 500 "took too long"). */
export const STATEMENT_TIMEOUT_MS = 10_000;
/** A transaction left open and idle this long is ended by PostgreSQL (its locks are released). */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 15_000;

/** Pool settings. Pure, so tests can check them and build short-lived pools from them. */
export function poolConfig(
  options: { connectionString?: string; max?: number; applicationName?: string } = {},
): PoolConfig {
  return {
    connectionString: options.connectionString ?? getDatabaseUrl(),
    max: options.max ?? getDatabasePoolMax(),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: options.applicationName ?? "credentialtrack-app",
    // Sent as connection parameters: they apply to every statement on these connections only
    // (not to migrations, which use the owner role and drizzle-kit).
    statement_timeout: STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
  };
}

/**
 * A pool that never crashes the process when PostgreSQL drops a connection (database restart,
 * network problem, or the idle-in-transaction timeout ending a session).
 *
 * pg reports such a drop as an 'error' EVENT. Node.js exits on an 'error' event nobody listens
 * to, and pg-pool only listens while a connection is idle in the pool - not while the app has
 * it checked out. So every connection gets its own permanent listener, and the pool gets one
 * too (pg-pool re-emits errors of idle connections on the pool). The broken connection is
 * discarded; the next query opens a new one.
 */
export function createPool(config: PoolConfig = poolConfig(), log: Logger = rootLogger): Pool {
  const pool = new Pool(config);
  pool.on("connect", (client) => {
    let reported = false;
    client.on("error", (err) => {
      // One drop can raise several errors (e.g. PostgreSQL's "session ended" message, then the
      // closed socket): log the first only. The listener stays, so later ones cannot crash.
      if (reported) return;
      reported = true;
      // Logged with the database error code / system error only (Stage 6.1 serializer).
      log.warn({ err, applicationName: config.application_name }, "Database connection lost");
    });
  });
  // Already logged by the connection's own listener above; this only prevents a crash.
  pool.on("error", () => {});
  return pool;
}

const globalForDb = globalThis as unknown as { ctPool?: Pool; ctDb?: Database };

export function getDb(): Database {
  if (!globalForDb.ctDb) {
    const pool = globalForDb.ctPool ?? createPool();
    globalForDb.ctPool = pool;
    globalForDb.ctDb = drizzle(pool, { schema });
  }
  return globalForDb.ctDb;
}

/**
 * Closes the pool and forgets it, so a later getDb() opens a fresh one. Safe to call more
 * than once (and when no pool was ever opened).
 */
export async function closeDb(): Promise<void> {
  const pool = globalForDb.ctPool;
  globalForDb.ctPool = undefined;
  globalForDb.ctDb = undefined;
  if (pool && !pool.ended) await pool.end();
}
