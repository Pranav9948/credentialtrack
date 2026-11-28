import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";

/**
 * drizzle-kit (migrations) configuration.
 *
 * Migrations run as credentialtrack_owner using DATABASE_MIGRATION_URL from .env.db.
 * The app itself never loads .env.db, so it can never use the owner credentials.
 * Override the target with DRIZZLE_DATABASE_URL (e.g. the test database or CI).
 */
if (existsSync(".env.db")) process.loadEnvFile(".env.db");

const url = process.env.DRIZZLE_DATABASE_URL ?? process.env.DATABASE_MIGRATION_URL;

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/server/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: url ?? "" },
  // Migration history lives in its own schema owned by the owner role (app role has no access).
  migrations: { schema: "drizzle", table: "__migrations" },
  strict: true,
  verbose: true,
});
