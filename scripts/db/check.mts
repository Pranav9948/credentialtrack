/**
 * Verifies the runtime database connection is safe: `npm run db:check`
 *
 * Connects with DATABASE_URL from .env.local (exactly like the app) and confirms the
 * role is the restricted app role: not a superuser, cannot bypass RLS, cannot create
 * tables, cannot become the owner, and can see no migration internals.
 */
import { existsSync } from "node:fs";
import pg from "pg";

if (existsSync(".env.local")) process.loadEnvFile(".env.local");

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set in .env.local. Run `npm run db:init-env`.");

const client = new pg.Client({ connectionString: url });
await client.connect();

const results: { check: string; ok: boolean; detail?: string }[] = [];
const record = (check: string, ok: boolean, detail?: string) => results.push({ check, ok, detail });

/** Expects the statement to be refused by PostgreSQL. */
async function expectDenied(check: string, sql: string) {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql);
    record(check, false, "statement was ALLOWED");
  } catch (error) {
    record(check, true, (error as { code?: string }).code ?? "denied");
  }
  await client.query("ROLLBACK TO SAVEPOINT attempt");
}

try {
  const { rows } = await client.query(
    `SELECT current_user AS role, current_database() AS db, r.rolsuper, r.rolbypassrls,
            r.rolcreatedb, r.rolcreaterole
     FROM pg_roles r WHERE r.rolname = current_user`,
  );
  const me = rows[0];
  record("connected as credentialtrack_app", me.role === "credentialtrack_app", me.role);
  record("database is credentialtrack", me.db === "credentialtrack", me.db);
  record("not a superuser", me.rolsuper === false);
  record("cannot bypass RLS", me.rolbypassrls === false);
  record("cannot create databases or roles", !me.rolcreatedb && !me.rolcreaterole);

  const ext = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'citext'");
  record("initial migration applied (citext)", ext.rowCount === 1);

  const memberOf = await client.query(
    `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
     JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = current_user`,
  );
  record("not a member of any other role", memberOf.rowCount === 0);

  const tenantTables = [
    "users",
    "organizations",
    "memberships",
    "invitations",
    "audit_events",
    "programs",
    "cohorts",
    "enrollments",
    "hour_entries",
  ];
  const rls = await client.query(
    `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)`,
    [tenantTables],
  );
  for (const table of tenantTables) {
    const row = rls.rows.find((r) => r.relname === table);
    record(`RLS enabled + forced on ${table}`, !!row?.relrowsecurity && !!row?.relforcerowsecurity);
  }

  await client.query("BEGIN");
  await expectDenied("cannot become the RLS helper role", "SET ROLE credentialtrack_rls");
  await expectDenied(
    "cannot disable RLS",
    "ALTER TABLE public.memberships DISABLE ROW LEVEL SECURITY",
  );
  await expectDenied(
    "cannot drop policies",
    "DROP POLICY memberships_select ON public.memberships",
  );
  await expectDenied("cannot read migration history", "SELECT * FROM drizzle.__migrations");
  await expectDenied("cannot create tables", "CREATE TABLE public.ct_check_probe (id int)");
  await expectDenied("cannot become the owner role", "SET ROLE credentialtrack_owner");
  await expectDenied("cannot create schemas", "CREATE SCHEMA ct_check_probe");
  await client.query("ROLLBACK");
} finally {
  await client.end();
}

console.table(results);
if (results.some((r) => !r.ok)) {
  console.error("❌ Runtime database role is NOT safe.");
  process.exit(1);
}
console.log("✅ Runtime database role is restricted correctly.");
