/**
 * Deployment database setup (runs in the "migrator" image as a one-off AWS ECS task):
 *   1. bootstrap.mts  - creates/updates the roles (owner, app, rls) and the app database
 *   2. staged-migrate.mts - applies every pending migration as credentialtrack_owner with
 *      Drizzle's own migrator, committing after each migration that adds an enum value (a single
 *      transaction would fail with SQLSTATE 55P04 on a database that is several migrations behind)
 *   3. bootstrap.mts again, then checks the history and that the app role is restricted
 * Safe to run again: everything is idempotent, applied migrations are skipped, and a failed
 * stage is rolled back while the stages before it stay applied (the next run resumes there).
 *
 * Environment (set by the ECS task definition; passwords come from Secrets Manager):
 *   DB_HOST, DB_PORT, DB_NAME, DB_MASTER_USER, DB_MASTER_PASSWORD,
 *   CT_OWNER_DB_PASSWORD, CT_APP_DB_PASSWORD,
 *   DB_SSLMODE (default verify-full), DB_SSL_ROOT_CERT (default /certs/rds-global-bundle.pem)
 * Passwords are never printed.
 */
import { spawnSync } from "node:child_process";
import pg from "pg";
import { describeHistory, runStagedMigrations } from "./staged-migrate.mts";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const host = required("DB_HOST");
const port = process.env.DB_PORT ?? "5432";
const database = process.env.DB_NAME ?? "credentialtrack";
const sslmode = process.env.DB_SSLMODE ?? "verify-full";
const sslrootcert = process.env.DB_SSL_ROOT_CERT ?? "/certs/rds-global-bundle.pem";
const tls =
  sslmode === "disable" ? "" : `?sslmode=${sslmode}&sslrootcert=${encodeURIComponent(sslrootcert)}`;

const url = (user: string, password: string, db: string) =>
  `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}${tls}`;

function run(step: string, args: string[], env: Record<string, string>) {
  console.log(`\n=== ${step} ===`);
  const result = spawnSync(args[0], args.slice(1), {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    console.error(`❌ ${step} failed (exit code ${result.status ?? "none"})`);
    process.exit(result.status ?? 1);
  }
}

// 1. Roles and database (as the RDS master user).
const bootstrapEnv = {
  DATABASE_ADMIN_URL: url(required("DB_MASTER_USER"), required("DB_MASTER_PASSWORD"), "postgres"),
  CT_DATABASES: database,
};
run("Bootstrap roles and database", ["node", "scripts/db/bootstrap.mts"], bootstrapEnv);

// 2. Migrations (as the owner role), in stages. Any failure stops here: later steps never run.
const ownerUrl = url("credentialtrack_owner", required("CT_OWNER_DB_PASSWORD"), database);
console.log("\n=== Apply migrations ===");
try {
  await runStagedMigrations({ connectionString: ownerUrl, folder: "./drizzle" });
} catch {
  console.error("❌ Apply migrations failed (the failed stage was rolled back)");
  process.exit(1);
}

// 3. Bootstrap again: finishes what had to wait for the migrations (e.g. removing a legacy
//    BYPASSRLS from credentialtrack_rls once the 0014 helper policies exist). No-op otherwise.
run("Finish role setup", ["node", "scripts/db/bootstrap.mts"], bootstrapEnv);

// 4. The history must list every migration in the journal, each exactly once.
console.log("\n=== Verify the migration history ===");
const history = await describeHistory(ownerUrl, "./drizzle");
if (history.missing.length || history.recorded !== history.expected) {
  console.error(
    `❌ Migration history is inconsistent: ${history.recorded} rows, ${history.expected} expected` +
      (history.missing.length ? `; missing: ${history.missing.join(", ")}` : ""),
  );
  process.exit(1);
}
console.log(`✅ ${history.recorded} migrations recorded; last: ${history.lastTag ?? "none"}`);
if (history.changedSinceApplied.length) {
  console.log(
    `⚠️  Files changed after they were applied: ${history.changedSinceApplied.join(", ")}`,
  );
}

// 5. Verify as the app role: connects, not privileged, RLS forced everywhere.
console.log("\n=== Verify the app role ===");
const client = new pg.Client({
  connectionString: url("credentialtrack_app", required("CT_APP_DB_PASSWORD"), database),
});
await client.connect();
try {
  const role = await client.query(
    "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
  );
  if (role.rows[0]?.rolsuper || role.rows[0]?.rolbypassrls) {
    throw new Error("credentialtrack_app must not be superuser or bypass RLS");
  }
  // No CredentialTrack role may keep a privileged attribute (incl. a legacy BYPASSRLS).
  const privileged = await client.query(
    `SELECT rolname FROM pg_roles WHERE rolname LIKE 'credentialtrack\\_%'
       AND (rolsuper OR rolreplication OR rolbypassrls OR rolcreatedb OR rolcreaterole)`,
  );
  if (privileged.rowCount) {
    throw new Error(`Roles still privileged: ${privileged.rows.map((r) => r.rolname).join(", ")}`);
  }
  const unprotected = await client.query(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
  );
  if (unprotected.rowCount) {
    throw new Error(
      `Tables without forced RLS: ${unprotected.rows.map((r) => r.relname).join(", ")}`,
    );
  }
  const ssl = await client.query("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
  console.log(`✅ App role OK; RLS forced on all tables; TLS: ${ssl.rows[0]?.ssl ? "yes" : "no"}`);
} finally {
  await client.end();
}
console.log("\n✅ Database ready.");
