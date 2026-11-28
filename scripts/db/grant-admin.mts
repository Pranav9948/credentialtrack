/**
 * Grant or revoke Platform Admin - the ONLY way to change users.is_platform_admin.
 *
 *   npm run admin:grant  -- --email person@example.com
 *   npm run admin:revoke -- --email person@example.com
 *
 * - The person must have signed in at least once with that email VERIFIED
 *   (users.email is only stored when Cognito verified it).
 * - Uses DATABASE_ADMIN_URL from .env.db (database administrator). The web app never has
 *   these credentials, and the app role is refused by the database if it tries.
 * - Targets the local development database (credentialtrack); set
 *   CT_ADMIN_SCRIPT_DATABASE=credentialtrack_test to target the test database (tests do).
 */
import { existsSync } from "node:fs";
import pg from "pg";

if (existsSync(".env.db")) process.loadEnvFile(".env.db");

const args = process.argv.slice(2);
const mode = args.includes("--revoke") ? "revoke" : args.includes("--grant") ? "grant" : null;
const emailIndex = args.indexOf("--email");
const email = emailIndex >= 0 ? args[emailIndex + 1]?.trim().toLowerCase() : undefined;
const database = process.env.CT_ADMIN_SCRIPT_DATABASE ?? "credentialtrack";

if (!mode || !email || !/^[^@\s]+@[^@\s]+$/.test(email)) {
  console.error("Usage: npm run admin:grant -- --email person@example.com");
  console.error("       npm run admin:revoke -- --email person@example.com");
  process.exit(2);
}
const adminUrl = process.env.DATABASE_ADMIN_URL;
if (!adminUrl) {
  console.error("DATABASE_ADMIN_URL is not set (run `npm run db:init-env`).");
  process.exit(2);
}

const url = new URL(adminUrl);
url.pathname = `/${database}`;
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
try {
  await client.query("BEGIN");
  const { rows } = await client.query<{ id: string; name: string; is_platform_admin: boolean }>(
    "SELECT id, name, is_platform_admin FROM users WHERE email = $1 FOR UPDATE",
    [email],
  );
  if (rows.length === 0) {
    throw new Error(
      `No user with verified email ${email}. They must sign in once (with a verified email) first.`,
    );
  }
  if (rows.length > 1) {
    throw new Error(`More than one user has email ${email}; refusing to guess. Resolve manually.`);
  }
  const [user] = rows;
  const target = mode === "grant";
  if (user.is_platform_admin === target) {
    console.log(`ℹ️  ${email} already ${target ? "is" : "is not"} a Platform Admin. No change.`);
  } else {
    await client.query("UPDATE users SET is_platform_admin = $1 WHERE id = $2", [target, user.id]);
    console.log(
      `✅ ${target ? "Granted" : "Revoked"} Platform Admin for ${email} (user ${user.id}) in database "${database}".`,
    );
  }
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(`❌ ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
