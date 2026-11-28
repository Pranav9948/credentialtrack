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
    // CI sets REQUIRE_DATABASE_TESTS=1: a missing database must FAIL the run, never skip.
    if (process.env.REQUIRE_DATABASE_TESTS === "1") {
      throw new Error(
        "REQUIRE_DATABASE_TESTS=1 but no test database is configured " +
          "(DATABASE_TEST_URL, DATABASE_TEST_MIGRATION_URL, DATABASE_ADMIN_URL).",
      );
    }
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
