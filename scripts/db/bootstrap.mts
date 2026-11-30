/**
 * Creates the database roles and databases (safe to run again): `npm run db:bootstrap`
 *
 * Connects with DATABASE_ADMIN_URL (superuser, from .env.db) and sets up:
 *   credentialtrack_owner  owns the databases and schema; runs migrations. Not a superuser.
 *   credentialtrack_app    used by the app at runtime: NOSUPERUSER, NOBYPASSRLS, NOCREATEDB,
 *                          NOCREATEROLE, NOINHERIT; can only read/write tables, not change them.
 * Databases: credentialtrack (development) and credentialtrack_test (automated tests).
 *
 * Passwords come from .env.db and are never printed.
 */
import { existsSync } from "node:fs";
import pg from "pg";

if (existsSync(".env.db")) process.loadEnvFile(".env.db");

const OWNER = "credentialtrack_owner";
const APP = "credentialtrack_app";
const RLS = "credentialtrack_rls";
// Deployments create only the app database: CT_DATABASES=credentialtrack (comma-separated).
const DATABASES = (process.env.CT_DATABASES ?? "credentialtrack,credentialtrack_test")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Run \`npm run db:init-env\` first.`);
  return value;
};

const adminUrl = required("DATABASE_ADMIN_URL");
const ownerPassword = required("CT_OWNER_DB_PASSWORD");
const appPassword = required("CT_APP_DB_PASSWORD");

/** Runs a statement with safely quoted identifiers (%I) and literals (%L). */
async function exec(client: pg.Client, template: string, ...args: string[]) {
  const placeholders = args.map((_, i) => `$${i + 1}::text`).join(", ");
  const { rows } = await client.query<{ sql: string }>(
    `SELECT format('${template.replace(/'/g, "''")}'${args.length ? ", " + placeholders : ""}) AS sql`,
    args,
  );
  await client.query(rows[0].sql);
}

async function connect(database?: string) {
  const url = new URL(adminUrl);
  if (database) url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

const admin = await connect();
try {
  // ---- Roles --------------------------------------------------------------------------
  const roleOptions: Record<string, string> = {
    [OWNER]: "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
    [APP]: "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT",
  };
  const passwords: Record<string, string> = { [OWNER]: ownerPassword, [APP]: appPassword };

  for (const role of [OWNER, APP]) {
    const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    const verb = exists.rowCount ? "ALTER" : "CREATE";
    await exec(
      admin,
      `${verb} ROLE %I WITH ${roleOptions[role]} PASSWORD %L`,
      role,
      passwords[role],
    );
    console.log(`✅ Role ${role} ${exists.rowCount ? "updated" : "created"}`);
  }
  // RLS helper role: cannot log in; owns the small SECURITY DEFINER helper functions that
  // RLS policies call (e.g. "is the current user an owner of org X?"). BYPASSRLS lets those
  // functions read memberships without re-triggering the same policies (infinite recursion).
  // The functions only return booleans/ids. The app role is NEVER a member of this role.
  const rlsExists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [RLS]);
  await exec(
    admin,
    `${rlsExists.rowCount ? "ALTER" : "CREATE"} ROLE %I WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT`,
    RLS,
  );
  // The owner may hand function ownership to the helper role during migrations
  // (SET option), but does not inherit its BYPASSRLS (attributes are never inherited).
  await exec(admin, "GRANT %I TO %I WITH INHERIT FALSE, SET TRUE", RLS, OWNER);
  console.log(`✅ Role ${RLS} ${rlsExists.rowCount ? "updated" : "created"}`);

  // Safety: the app role must not be a member of any other role (e.g. the owner).
  const memberships = await admin.query(
    `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
     JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1`,
    [APP],
  );
  for (const { rolname } of memberships.rows) await exec(admin, "REVOKE %I FROM %I", rolname, APP);

  // ---- Databases ----------------------------------------------------------------------
  for (const database of DATABASES) {
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (!exists.rowCount) {
      await exec(admin, "CREATE DATABASE %I OWNER %I", database, OWNER);
      console.log(`✅ Database ${database} created`);
    } else {
      await exec(admin, "ALTER DATABASE %I OWNER TO %I", database, OWNER);
      console.log(`✅ Database ${database} exists`);
    }
    await exec(admin, "REVOKE ALL ON DATABASE %I FROM PUBLIC", database);
    await exec(admin, "GRANT CONNECT ON DATABASE %I TO %I", database, APP);

    // Schema permissions inside each database.
    const db = await connect(database);
    try {
      await exec(db, "ALTER SCHEMA public OWNER TO %I", OWNER);
      await db.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
      await exec(db, "GRANT USAGE ON SCHEMA public TO %I", APP);
      // Tables the owner creates later (migrations) are automatically usable - but not
      // alterable - by the app role. RLS policies (Step 5.2) then restrict which ROWS.
      await exec(
        db,
        "ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I",
        OWNER,
        APP,
      );
      await exec(
        db,
        "ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I",
        OWNER,
        APP,
      );
      console.log(`✅ Schema permissions set in ${database}`);
    } finally {
      await db.end();
    }
  }

  // ---- Verify -------------------------------------------------------------------------
  const { rows } = await admin.query(
    `SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit
     FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
    [[OWNER, APP, RLS]],
  );
  console.table(rows);
  const app = rows.find((r) => r.rolname === APP);
  if (!app || app.rolsuper || app.rolbypassrls || app.rolcreatedb || app.rolcreaterole) {
    throw new Error(`${APP} has unsafe privileges`);
  }
  const appMemberOf = await admin.query(
    `SELECT 1 FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1`,
    [APP],
  );
  if (appMemberOf.rowCount) throw new Error(`${APP} must not be a member of any role`);
  console.log("✅ Bootstrap complete.");
} finally {
  await admin.end();
}
