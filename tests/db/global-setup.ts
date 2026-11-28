import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { TEST_DB, hasTestDatabase, seed } from "./test-db";

/**
 * Vitest global setup: bring the TEST database up to date (as the owner role) and load
 * synthetic fixtures once. Skipped when no test database is configured.
 */
export default async function setup() {
  if (!hasTestDatabase) {
    console.warn("⚠️  No test database configured - database tests will be skipped.");
    return;
  }
  const pool = new pg.Pool({ connectionString: TEST_DB.migration });
  try {
    await migrate(drizzle(pool), {
      migrationsFolder: "./drizzle",
      migrationsSchema: "drizzle",
      migrationsTable: "__migrations",
    });
  } finally {
    await pool.end();
  }
  await seed();
}
