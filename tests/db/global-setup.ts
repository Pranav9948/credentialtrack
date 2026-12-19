import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import {
  TEST_DB,
  assertSafeTestTarget,
  hasTestDatabase,
  seed,
  verifyTestConnection,
} from "./test-db";

/**
 * Vitest global setup: bring the TEST database up to date (as the owner role) and load
 * synthetic fixtures once. Skipped when no test database is configured.
 *
 * Safety: every connection is checked twice before anything is changed - its settings must name
 * credentialtrack_test on a local host, and the open connection must report
 * current_database() = credentialtrack_test. Any failure stops the whole run (fail closed).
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

  const targets: [string | undefined, string][] = [
    [TEST_DB.migration, "DATABASE_TEST_MIGRATION_URL"],
    [TEST_DB.admin, "DATABASE_TEST_ADMIN_URL"],
    [TEST_DB.app, "DATABASE_TEST_URL"],
  ];
  for (const [url, label] of targets) assertSafeTestTarget(url, label);
  for (const [url, label] of targets) {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await verifyTestConnection(client, label);
    } finally {
      await client.end();
    }
  }

  // Migrate on ONE connection that has just been verified.
  const migrator = new pg.Client({ connectionString: TEST_DB.migration });
  await migrator.connect();
  try {
    await verifyTestConnection(migrator, "DATABASE_TEST_MIGRATION_URL");
    await migrate(drizzle(migrator), {
      migrationsFolder: "./drizzle",
      migrationsSchema: "drizzle",
      migrationsTable: "__migrations",
    });
  } finally {
    await migrator.end();
  }
  await seed();
}
