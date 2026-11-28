import "server-only";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { getDatabaseUrl } from "@/server/env";
import * as schema from "./schema";

/**
 * Runtime database connection (APP role only - see getDatabaseUrl()).
 *
 * One connection pool per server process. In development, Next.js reloads modules on
 * every change, so the pool is kept on globalThis to avoid opening new connections each time.
 */
type Database = NodePgDatabase<typeof schema> & { $client: Pool };

const globalForDb = globalThis as unknown as { ctPool?: Pool; ctDb?: Database };

export function getDb(): Database {
  if (!globalForDb.ctDb) {
    const pool =
      globalForDb.ctPool ??
      new Pool({
        connectionString: getDatabaseUrl(),
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        application_name: "credentialtrack-app",
      });
    globalForDb.ctPool = pool;
    globalForDb.ctDb = drizzle(pool, { schema });
  }
  return globalForDb.ctDb;
}
