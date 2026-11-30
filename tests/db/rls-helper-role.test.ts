import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * The RLS helper role works WITHOUT BYPASSRLS (drizzle/0014_rls_helper_policies.sql), because
 * Amazon RDS cannot give that attribute to any role we create. Every other database test then
 * proves the helpers still work: they all run against this role setup (CI bootstraps fresh).
 *
 * If this file fails locally with "rolbypassrls", your local role predates the change: run
 * `npm run db:migrate` and then `npm run db:bootstrap` once.
 */
describe.skipIf(!hasTestDatabase)("RLS helper role (no BYPASSRLS, RDS-compatible)", () => {
  let admin: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
  });

  it("credentialtrack_rls cannot log in and has no privileged attributes", async () => {
    const { rows } = await admin.query(
      `SELECT rolcanlogin, rolsuper, rolreplication, rolbypassrls, rolcreatedb, rolcreaterole
         FROM pg_roles WHERE rolname = 'credentialtrack_rls'`,
    );
    expect(rows).toEqual([
      {
        rolcanlogin: false,
        rolsuper: false,
        rolreplication: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
      },
    ]);
  });

  it("no application role has a privileged attribute", async () => {
    const { rows } = await admin.query(
      `SELECT rolname FROM pg_roles
        WHERE rolname LIKE 'credentialtrack\\_%'
          AND (rolsuper OR rolreplication OR rolbypassrls OR rolcreatedb OR rolcreaterole)`,
    );
    expect(rows).toEqual([]);
  });

  it("every table with row-level security has the helper policy, for that role only", async () => {
    const { rows } = await admin.query(
      `SELECT c.relname AS table,
              p.polname IS NOT NULL AS has_policy,
              p.polcmd AS command,
              p.polpermissive AS permissive,
              (SELECT array_agg(r.rolname::text ORDER BY r.rolname)
                 FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_policy p ON p.polrelid = c.oid AND p.polname = 'rls_helper_all'
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
        ORDER BY c.relname`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(13);
    for (const row of rows) {
      expect(row, row.table).toMatchObject({
        has_policy: true,
        command: "*", // ALL
        permissive: true,
        roles: ["credentialtrack_rls"],
      });
    }
  });

  it("the app role is not a member of the helper role and cannot become it", async () => {
    const member = await admin.query(
      "SELECT pg_has_role('credentialtrack_app', 'credentialtrack_rls', 'MEMBER') AS m",
    );
    expect(member.rows[0].m).toBe(false);
    const app = new pg.Client({ connectionString: TEST_DB.app });
    await app.connect();
    try {
      await expect(app.query("SET ROLE credentialtrack_rls")).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      await app.end();
    }
  });
});
