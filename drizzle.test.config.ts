import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";
import base from "./drizzle.config";

/** Same as drizzle.config.ts, but targets the TEST database (credentialtrack_test). */
if (existsSync(".env.db")) process.loadEnvFile(".env.db");

export default defineConfig({
  ...base,
  dbCredentials: { url: process.env.DATABASE_TEST_MIGRATION_URL ?? "" },
});
