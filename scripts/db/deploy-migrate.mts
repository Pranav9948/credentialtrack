/**
 * Deployment database setup (runs in the "migrator" image as a one-off AWS ECS task):
 *   1. bootstrap.mts  - creates/updates the roles (owner, app, rls) and the app database
 *   2. drizzle-kit migrate - applies every migration as credentialtrack_owner
 *   3. verifies the app role is restricted (same rules as `npm run db:check`)
 * Safe to run again: everything is idempotent, applied migrations are skipped.
 *
 * Environment (set by the ECS task definition; passwords come from Secrets Manager):
 *   DB_HOST, DB_PORT, DB_NAME, DB_MASTER_USER, DB_MASTER_PASSWORD,
 *   CT_OWNER_DB_PASSWORD, CT_APP_DB_PASSWORD,
 *   DB_SSLMODE (default verify-full), DB_SSL_ROOT_CERT (default /certs/rds-global-bundle.pem)
 * Passwords are never printed.
 */
import { spawnSync } from "node:child_process";
import pg from "pg";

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

// 2. Migrations (as the owner role).
const ownerUrl = url("credentialtrack_owner", required("CT_OWNER_DB_PASSWORD"), database);
run("Apply migrations", ["node", "node_modules/drizzle-kit/bin.cjs", "migrate"], {
  DRIZZLE_DATABASE_URL: ownerUrl,
});

// 3. Bootstrap again: finishes what had to wait for the migrations (e.g. removing a legacy
//    BYPASSRLS from credentialtrack_rls once the 0014 helper policies exist). No-op otherwise.
run("Finish role setup", ["node", "scripts/db/bootstrap.mts"], bootstrapEnv);

// 4. Verify as the app role: connects, not privileged, RLS forced everywhere.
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
  const migrations = await client
    .query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")
    .catch(() => null);
  console.log(
    `✅ App role OK; RLS forced on all tables; TLS: ${ssl.rows[0]?.ssl ? "yes" : "no"}` +
      (migrations ? `; migrations applied: ${migrations.rows[0].n}` : ""),
  );
} finally {
  await client.end();
}
console.log("\n✅ Database ready.");
