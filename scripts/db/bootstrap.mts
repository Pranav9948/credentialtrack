/**
 * Creates the database roles and databases (safe to run again): `npm run db:bootstrap`
 *
 * Connects with DATABASE_ADMIN_URL and sets up:
 *   credentialtrack_owner  owns the databases and schema; runs migrations. Not a superuser.
 *   credentialtrack_app    used by the app at runtime: no superuser, no BYPASSRLS, NOCREATEDB,
 *                          NOCREATEROLE, NOINHERIT; can only read/write tables, not change them.
 *   credentialtrack_rls    cannot log in; owns the SECURITY DEFINER helper functions that the RLS
 *                          policies call. Gets its row access from its own policies
 *                          (drizzle/0014_rls_helper_policies.sql), NOT from BYPASSRLS.
 *   credentialtrack_integration_ingest / _processor / _api   (Stage 13, one per Lambda)
 *                          NO table privileges; may only execute their own SECURITY DEFINER
 *                          functions (drizzle/0048-0050). Members of no role. LOGIN only when
 *                          their password variable is set (CT_INTEGRATION_INGEST_DB_PASSWORD,
 *                          CT_INTEGRATION_PROCESSOR_DB_PASSWORD, CT_INTEGRATION_API_DB_PASSWORD);
 *                          otherwise NOLOGIN, so the migrations' grants work everywhere but
 *                          nobody can connect until the deployment supplies a password.
 *   credentialtrack_automation   (Stage 15, the automation API Lambda called by n8n)
 *                          NO table privileges; may only execute its own SECURITY DEFINER
 *                          functions (drizzle/0060). Member of no role. Always LOGIN (0060's
 *                          preflight requires it), but with PASSWORD NULL unless
 *                          CT_AUTOMATION_DB_PASSWORD is set - so nobody can connect until a
 *                          deployment supplies one. statement_timeout and
 *                          idle_in_transaction_session_timeout are 60s (job fencing: a worker that
 *                          died can never commit work after its run was restarted).
 * Databases: credentialtrack (development) and credentialtrack_test (automated tests), or
 * CT_DATABASES=a,b (deployments create only credentialtrack).
 *
 * Works with two kinds of admin:
 *   - a real superuser (local Docker, CI): also forces the protected attributes off;
 *   - the Amazon RDS master user (CREATEROLE + CREATEDB, NOT a superuser). Since PostgreSQL 16
 *     such a role may not even MENTION SUPERUSER, REPLICATION or BYPASSRLS in CREATE/ALTER ROLE
 *     unless it has them itself. New roles never have them (that is the default), so the script
 *     leaves them out and verifies afterwards instead.
 *
 * Passwords come from the environment (.env.db locally, Secrets Manager on AWS) and are never
 * printed.
 */
import { existsSync } from "node:fs";
import pg from "pg";
import {
  TABLES_MISSING_HELPER_POLICY_SQL,
  planProtectedAttributeRemoval,
  refusalMessage,
  type RoleAttributes,
} from "./role-plan.mts";

if (existsSync(".env.db")) process.loadEnvFile(".env.db");

const OWNER = "credentialtrack_owner";
const APP = "credentialtrack_app";
const RLS = "credentialtrack_rls";
// Stage 13 integration roles: [name, password variable, connection limit].
const INTEGRATION_ROLES: [string, string, number][] = [
  ["credentialtrack_integration_ingest", "CT_INTEGRATION_INGEST_DB_PASSWORD", 10],
  ["credentialtrack_integration_processor", "CT_INTEGRATION_PROCESSOR_DB_PASSWORD", 2],
  ["credentialtrack_integration_api", "CT_INTEGRATION_API_DB_PASSWORD", 10],
];
const INTEGRATION_ROLE_NAMES = INTEGRATION_ROLES.map(([name]) => name);
// Stage 15 automation role (drizzle/0060). The timeouts are checked by 0060's preflight, which
// compares the stored text exactly: keep them as '60s'.
const AUTOMATION = "credentialtrack_automation";
const AUTOMATION_PASSWORD_VARIABLE = "CT_AUTOMATION_DB_PASSWORD";
const AUTOMATION_CONNECTION_LIMIT = 5;
const AUTOMATION_SETTINGS: [string, string][] = [
  ["statement_timeout", "60s"],
  ["idle_in_transaction_session_timeout", "60s"],
];
// Roles that execute only their own functions: no memberships, CONNECT only.
const FUNCTION_ONLY_ROLES = [...INTEGRATION_ROLE_NAMES, AUTOMATION];
const ALL_ROLES = [OWNER, APP, RLS, ...FUNCTION_ONLY_ROLES];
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

/** Same server and TLS settings as the admin URL, optionally another user and database. */
async function connect(options: { database?: string; user?: string; password?: string } = {}) {
  const url = new URL(adminUrl);
  if (options.database) url.pathname = `/${options.database}`;
  if (options.user) url.username = encodeURIComponent(options.user);
  if (options.password) url.password = encodeURIComponent(options.password);
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

const roleExists = async (client: pg.Client, role: string) =>
  Boolean((await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount);

const admin = await connect();
let temporaryOwnerGrant = false;
let isSuperuserAdmin = true; // set from the server below; true = no cleanup needed
try {
  const me = await admin.query<{ rolname: string; rolsuper: boolean }>(
    "SELECT rolname, rolsuper FROM pg_roles WHERE rolname = current_user",
  );
  const adminRole = me.rows[0].rolname;
  const isSuperuser = me.rows[0].rolsuper;
  isSuperuserAdmin = isSuperuser;
  console.log(`Connected as ${isSuperuser ? "a superuser" : "a non-superuser admin (e.g. RDS)"}`);

  // ---- Roles --------------------------------------------------------------------------
  // SUPERUSER / REPLICATION / BYPASSRLS are never written here (new roles never have them;
  // PostgreSQL 16+ refuses even "NO..." from an admin that lacks the attribute). Any that an
  // existing role still has are removed one by one further below (see role-plan.mts).
  const roles: { name: string; options: string; password?: string }[] = [
    { name: OWNER, options: "LOGIN INHERIT NOCREATEDB NOCREATEROLE", password: ownerPassword },
    { name: APP, options: "LOGIN NOINHERIT NOCREATEDB NOCREATEROLE", password: appPassword },
    // NOLOGIN: nobody can connect as it. Its row access comes from 0014's policies.
    { name: RLS, options: "NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE" },
    // Integration roles: LOGIN only with a password; without one, NOLOGIN and no password.
    ...INTEGRATION_ROLES.map(([name, variable, limit]) => {
      const password = process.env[variable] || undefined;
      return password
        ? {
            name,
            options: `LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${limit}`,
            password,
          }
        : {
            name,
            options: `NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${limit} PASSWORD NULL`,
          };
    }),
    // Automation role: always LOGIN (0060 requires it); without a password nobody can connect.
    ((password) =>
      password
        ? {
            name: AUTOMATION,
            options: `LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${AUTOMATION_CONNECTION_LIMIT}`,
            password,
          }
        : {
            name: AUTOMATION,
            options: `LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${AUTOMATION_CONNECTION_LIMIT} PASSWORD NULL`,
          })(process.env[AUTOMATION_PASSWORD_VARIABLE] || undefined),
  ];
  for (const role of roles) {
    const exists = await roleExists(admin, role.name);
    const verb = exists ? "ALTER" : "CREATE";
    if (role.password) {
      await exec(
        admin,
        `${verb} ROLE %I WITH ${role.options} PASSWORD %L`,
        role.name,
        role.password,
      );
    } else {
      await exec(admin, `${verb} ROLE %I WITH ${role.options}`, role.name);
    }
    console.log(`✅ Role ${role.name} ${exists ? "updated" : "created"}`);
  }
  for (const [setting, value] of AUTOMATION_SETTINGS) {
    await exec(admin, `ALTER ROLE %I SET ${setting} = %L`, AUTOMATION, value);
  }

  // The owner may SET ROLE to the helper role during migrations (to create its functions), but
  // never inherits its privileges. GRANT is idempotent (an existing grant is updated).
  await exec(admin, "GRANT %I TO %I WITH INHERIT FALSE, SET TRUE", RLS, OWNER);

  // Safety: the app role, the integration roles and the automation role must not be members of
  // any other role (e.g. the owner, the helper, the app role or each other).
  for (const member of [APP, ...FUNCTION_ONLY_ROLES]) {
    const memberships = await admin.query<{ rolname: string }>(
      `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1`,
      [member],
    );
    for (const { rolname } of memberships.rows) {
      await exec(admin, "REVOKE %I FROM %I", rolname, member);
    }
  }

  // ---- Databases ----------------------------------------------------------------------
  // Making credentialtrack_owner the OWNER of a database requires (PostgreSQL 16+) that a
  // non-superuser admin can SET ROLE to it. The RDS master user created the role, so it holds
  // ADMIN OPTION on it and may grant itself that ability - temporarily, only when needed, and
  // always taken back (finally block below). Its ADMIN OPTION (needed to change the password
  // on the next run) is a separate grant and is kept.
  const tablesMissingHelperPolicy: string[] = [];
  for (const database of DATABASES) {
    const db = await admin.query<{ owner: string }>(
      "SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1",
      [database],
    );
    const needsOwnerChange = !db.rowCount || db.rows[0].owner !== OWNER;
    if (needsOwnerChange && !isSuperuser && !temporaryOwnerGrant) {
      await exec(admin, "GRANT %I TO %I WITH INHERIT FALSE, SET TRUE", OWNER, adminRole);
      temporaryOwnerGrant = true;
    }
    if (!db.rowCount) {
      await exec(admin, "CREATE DATABASE %I OWNER %I", database, OWNER);
      console.log(`✅ Database ${database} created`);
    } else if (needsOwnerChange) {
      await exec(admin, "ALTER DATABASE %I OWNER TO %I", database, OWNER);
      console.log(`✅ Database ${database} now owned by ${OWNER}`);
    } else {
      console.log(`✅ Database ${database} exists`);
    }

    // Inside the database, act AS the owner (its password was just set). The owner owns the
    // database, so it may change the public schema and set its own default privileges - no
    // superuser needed, identical locally and on RDS.
    const asOwner = await connect({ database, user: OWNER, password: ownerPassword });
    try {
      await exec(asOwner, "REVOKE ALL ON DATABASE %I FROM PUBLIC", database);
      await exec(asOwner, "GRANT CONNECT ON DATABASE %I TO %I", database, APP);
      // CONNECT only (no TEMPORARY: PUBLIC lost it above). Their functions come from 0048-0050
      // (integration roles) and 0060 (automation role).
      for (const role of FUNCTION_ONLY_ROLES) {
        await exec(asOwner, "GRANT CONNECT ON DATABASE %I TO %I", database, role);
      }
      await exec(asOwner, "ALTER SCHEMA public OWNER TO %I", OWNER);
      await asOwner.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
      await exec(asOwner, "GRANT USAGE ON SCHEMA public TO %I", APP);
      // Tables the owner creates later (migrations) are automatically usable - but not
      // alterable - by the app role. RLS policies then restrict which ROWS.
      await exec(
        asOwner,
        "ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I",
        OWNER,
        APP,
      );
      await exec(
        asOwner,
        "ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I",
        OWNER,
        APP,
      );
      console.log(`✅ Schema permissions set in ${database}`);

      // Are the RLS helper policies (migration 0014) in place? A new, empty database is ready.
      const missing = await asOwner.query<{ relname: string }>(TABLES_MISSING_HELPER_POLICY_SQL);
      for (const { relname } of missing.rows)
        tablesMissingHelperPolicy.push(`${database}.${relname}`);
    } finally {
      await asOwner.end();
    }
  }

  // ---- Protected attributes left over from older versions -----------------------------
  // e.g. credentialtrack_rls WITH BYPASSRLS, created by an earlier deployment attempt. Only the
  // attributes actually set are touched, one statement each, so PostgreSQL's own rule decides
  // (the RDS master user can remove BYPASSRLS: it created the role with it).
  const current = await admin.query<RoleAttributes>(
    `SELECT rolname, rolsuper, rolreplication, rolbypassrls FROM pg_roles
      WHERE rolname = ANY($1) ORDER BY rolname`,
    [ALL_ROLES],
  );
  const plan = planProtectedAttributeRemoval(current.rows, {
    helperRole: RLS,
    helperPoliciesReady: tablesMissingHelperPolicy.length === 0,
  });
  for (const change of plan.remove) {
    try {
      await exec(admin, `ALTER ROLE %I WITH NO${change.attribute}`, change.role);
      console.log(`✅ Removed ${change.attribute} from ${change.role}`);
    } catch (error) {
      if ((error as { code?: string }).code === "42501") {
        throw new Error(refusalMessage(change, adminRole), { cause: error });
      }
      throw error;
    }
  }
  for (const p of plan.postponed) {
    console.warn(
      `⚠️  Kept ${p.attribute} on ${p.role} for now: ${p.reason} ` +
        `(missing on: ${tablesMissingHelperPolicy.slice(0, 5).join(", ")}${tablesMissingHelperPolicy.length > 5 ? ", ..." : ""}).`,
    );
  }
  const postponed = new Set(plan.postponed.map((p) => `${p.role}:${p.attribute}`));

  // ---- Verify -------------------------------------------------------------------------
  const { rows } = await admin.query(
    `SELECT rolname, rolsuper, rolreplication, rolbypassrls, rolcreatedb, rolcreaterole,
            rolinherit, rolcanlogin
       FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
    [ALL_ROLES],
  );
  console.table(rows);
  for (const r of rows) {
    const bypassAllowedForNow = r.rolbypassrls && postponed.has(`${r.rolname}:BYPASSRLS`);
    if (
      r.rolsuper ||
      r.rolreplication ||
      (r.rolbypassrls && !bypassAllowedForNow) ||
      r.rolcreatedb ||
      r.rolcreaterole
    ) {
      throw new Error(
        `${r.rolname} still has a privileged attribute (superuser, replication, BYPASSRLS, ` +
          `createdb or createrole) after the bootstrap tried to remove it.`,
      );
    }
  }
  if (rows.find((r) => r.rolname === RLS)?.rolcanlogin) throw new Error(`${RLS} must not log in`);

  // Only the owner may switch to the helper role (to create its functions in migrations), and
  // never inherits its rights. The RDS master user's automatic ADMIN grant (it created the role)
  // is allowed: that user is already the database administrator.
  const helperMembers = await admin.query<{ member: string; inherit: boolean; set: boolean }>(
    `SELECT u.rolname AS member, m.inherit_option AS inherit, m.set_option AS set
       FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles u ON u.oid = m.member
      WHERE r.rolname = $1 AND (m.inherit_option OR m.set_option)`,
    [RLS],
  );
  for (const m of helperMembers.rows) {
    if (m.member !== OWNER || m.inherit) {
      throw new Error(
        `${m.member} must not be able to use ${RLS} (only ${OWNER}, without INHERIT)`,
      );
    }
  }
  const appMemberOf = await admin.query(
    `SELECT 1 FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1`,
    [APP],
  );
  if (appMemberOf.rowCount) throw new Error(`${APP} must not be a member of any role`);
  const integrationMemberOf = await admin.query<{ member: string }>(
    `SELECT u.rolname AS member FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member
      WHERE u.rolname = ANY($1)`,
    [FUNCTION_ONLY_ROLES],
  );
  if (integrationMemberOf.rowCount) {
    throw new Error(`${integrationMemberOf.rows[0].member} must not be a member of any role`);
  }
  const integrationMembers = await admin.query<{ member: string }>(
    `SELECT u.rolname AS member FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles u ON u.oid = m.member
      WHERE r.rolname = ANY($1) AND (m.inherit_option OR m.set_option)`,
    [FUNCTION_ONLY_ROLES],
  );
  if (integrationMembers.rowCount) {
    throw new Error(
      `${integrationMembers.rows[0].member} must not be able to use an integration or automation role`,
    );
  }
  // The automation role: LOGIN and both 60s timeouts (exactly what 0060's preflight checks).
  const automation = await admin.query<{ rolcanlogin: boolean; rolconfig: string[] | null }>(
    "SELECT rolcanlogin, rolconfig FROM pg_roles WHERE rolname = $1",
    [AUTOMATION],
  );
  const automationConfig = automation.rows[0]?.rolconfig ?? [];
  if (
    !automation.rows[0]?.rolcanlogin ||
    AUTOMATION_SETTINGS.some(([k, v]) => !automationConfig.includes(`${k}=${v}`))
  ) {
    throw new Error(`${AUTOMATION} must be LOGIN with statement and idle timeouts of 60s`);
  }
  console.log(
    plan.postponed.length
      ? "✅ Bootstrap complete - run the migrations, then this script once more to finish."
      : "✅ Bootstrap complete.",
  );
} finally {
  try {
    // Non-superuser admin: always take back the temporary grant - also one left behind by an
    // earlier run that crashed. Revokes only grants made BY this admin (the automatic ADMIN
    // grant stays); if there is none, PostgreSQL only prints a warning.
    if (temporaryOwnerGrant || !isSuperuserAdmin) {
      admin.on("notice", () => {}); // the "has not been granted" warning is expected
      await exec(admin, "REVOKE %I FROM CURRENT_USER", OWNER);
    }
  } finally {
    await admin.end();
  }
}
