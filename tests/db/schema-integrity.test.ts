import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EXPECTED_INDEXES,
  FK_INDEX_ALLOWLIST,
  expectedIndexProblems,
  foreignKeyIndexProblems,
  isCoveredByIndex,
  readCatalog,
  schemaProblems,
  tenantTableProblems,
  type Catalog,
} from "./schema-guards";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Schema-integrity guards against the REAL test database (Step 6.3).
 *
 * - The real schema is read as the restricted app role (catalog reads need no privileges).
 * - The "the guard really catches it" checks run in a throwaway schema inside a transaction
 *   on the TEST database (credentialtrack_test, as its fixture superuser) that is always
 *   rolled back. Nothing is created in, or changed on, the development database.
 */
describe.skipIf(!hasTestDatabase)("schema integrity (real test database)", () => {
  let app: pg.Client;
  let admin: pg.Client;
  let catalog: Catalog;

  beforeAll(async () => {
    app = new pg.Client({ connectionString: TEST_DB.app });
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await Promise.all([app.connect(), admin.connect()]);
    catalog = await readCatalog(app, "public");
  });

  afterAll(async () => {
    await Promise.all([app.end(), admin.end()]);
  });

  it("reads the whole schema (so the guards cannot pass by seeing nothing)", () => {
    expect(catalog.tables.map((t) => t.table)).toEqual([
      "api_idempotency_keys",
      "assessment_attempt_scores",
      "assessment_attempts",
      "assessment_criteria",
      "assessment_request_questions",
      "assessment_requests",
      "assessments",
      "assistant_chunks",
      "assistant_materials",
      "assistant_requests",
      "assistant_settings",
      "audit_events",
      "automation_job_runs",
      "certificate_documents",
      "certificate_expiry_flags",
      "certificates",
      "cohort_progress_revisions",
      "cohort_trainers",
      "cohorts",
      "completions",
      "courses",
      "credential_requirements",
      "email_deliveries",
      "email_preferences",
      "enrollments",
      "hour_entries",
      "inbound_event_attempts",
      "inbound_events",
      "integration_api_clients",
      "integration_api_secret_ops",
      "integration_cognito_tasks",
      "integration_signing_secrets",
      "integrations",
      "invitations",
      "material_progress",
      "materials",
      "memberships",
      "modules",
      "notifications",
      "organizations",
      "outgoing_events",
      "programs",
      "report_download_attempts",
      "report_exports",
      "report_schedule_runs",
      "report_schedules",
      "users",
      "webhook_deliveries",
      "webhook_delivery_attempts",
      "webhook_endpoint_secrets",
      "webhook_endpoints",
    ]);
    expect(catalog.foreignKeys).toHaveLength(112);
    expect(catalog.indexes.length).toBeGreaterThanOrEqual(28);
  });

  it("the current schema has no problems", () => {
    expect(schemaProblems(catalog)).toEqual([]);
  });

  it("every foreign key is indexed, except exactly the allowlisted ones", () => {
    const uncovered = catalog.foreignKeys
      .filter((fk) => !isCoveredByIndex(fk, catalog.indexes))
      .map((fk) => fk.name)
      .sort();
    expect(uncovered).toEqual(Object.keys(FK_INDEX_ALLOWLIST).sort());
  });

  it("all tenant tables are protected by forced RLS", () => {
    const tenant = catalog.tables.filter((t) => t.organizationIdNotNull !== null);
    expect(tenant.map((t) => t.table)).toEqual([
      "api_idempotency_keys",
      "assessment_attempt_scores",
      "assessment_attempts",
      "assessment_criteria",
      "assessment_request_questions",
      "assessment_requests",
      "assessments",
      "assistant_chunks",
      "assistant_materials",
      "assistant_requests",
      "assistant_settings",
      "audit_events",
      "certificate_documents",
      "certificate_expiry_flags",
      "certificates",
      "cohort_progress_revisions",
      "cohort_trainers",
      "cohorts",
      "completions",
      "courses",
      "credential_requirements",
      "email_deliveries",
      "email_preferences",
      "enrollments",
      "hour_entries",
      "inbound_event_attempts",
      "inbound_events",
      "integration_api_clients",
      "integration_api_secret_ops",
      "integration_cognito_tasks",
      "integration_signing_secrets",
      "integrations",
      "invitations",
      "material_progress",
      "materials",
      "memberships",
      "modules",
      "notifications",
      "outgoing_events",
      "programs",
      "report_download_attempts",
      "report_exports",
      "report_schedule_runs",
      "report_schedules",
      "webhook_deliveries",
      "webhook_delivery_attempts",
      "webhook_endpoint_secrets",
      "webhook_endpoints",
    ]);
    expect(tenantTableProblems(catalog.tables)).toEqual([]);
  });

  it("every hot-path index exists with its expected definition", () => {
    expect(EXPECTED_INDEXES).toHaveLength(54);
    expect(expectedIndexProblems(catalog.indexes)).toEqual([]);
  });

  describe("the guards catch real mistakes (throwaway schema, rolled back)", () => {
    const SCHEMA = "ct_guard_probe";

    /** Runs fn inside BEGIN ... ROLLBACK on the TEST database with a fresh probe schema. */
    async function inProbeSchema(fn: () => Promise<void>) {
      expect((await admin.query("SELECT current_database() AS db")).rows[0].db).toBe(
        "credentialtrack_test",
      );
      await admin.query("BEGIN");
      try {
        await admin.query(`CREATE SCHEMA ${SCHEMA}`);
        await admin.query(`CREATE TABLE ${SCHEMA}.orgs (id uuid PRIMARY KEY)`);
        await fn();
      } finally {
        await admin.query("ROLLBACK");
      }
    }
    const probe = () => readCatalog(admin, SCHEMA);

    afterAll(async () => {
      // Proof that nothing was left behind.
      const { rowCount } = await admin.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [
        SCHEMA,
      ]);
      expect(rowCount).toBe(0);
    });

    it("a new tenant table without an FK index, RLS or NOT NULL is reported, then passes when fixed", async () => {
      await inProbeSchema(async () => {
        await admin.query(
          `CREATE TABLE ${SCHEMA}.cohorts (id uuid PRIMARY KEY,
             organization_id uuid REFERENCES ${SCHEMA}.orgs (id))`,
        );
        let c = await probe();
        expect(foreignKeyIndexProblems(c, {})).toEqual([
          expect.stringMatching(/cohorts\.cohorts_organization_id_fkey: .*no covering index/),
        ]);
        expect(tenantTableProblems(c.tables)).toEqual([
          "cohorts: row-level security is not enabled.",
          "cohorts: row-level security is not FORCED.",
          "cohorts: has no RLS policies (all access denied).",
          "cohorts: organization_id must be NOT NULL.",
        ]);

        // A partial index does not count; a normal one does.
        await admin.query(
          `CREATE INDEX cohorts_org_partial ON ${SCHEMA}.cohorts (organization_id) WHERE id IS NOT NULL`,
        );
        expect(foreignKeyIndexProblems(await probe(), {})).toHaveLength(1);
        await admin.query(`CREATE INDEX cohorts_org_idx ON ${SCHEMA}.cohorts (organization_id)`);

        // Enabled but not forced is still reported.
        await admin.query(`ALTER TABLE ${SCHEMA}.cohorts ENABLE ROW LEVEL SECURITY`);
        expect(tenantTableProblems((await probe()).tables)).toContain(
          "cohorts: row-level security is not FORCED.",
        );
        await admin.query(`ALTER TABLE ${SCHEMA}.cohorts FORCE ROW LEVEL SECURITY`);
        await admin.query(`CREATE POLICY p ON ${SCHEMA}.cohorts USING (false)`);
        await admin.query(
          `ALTER TABLE ${SCHEMA}.cohorts ALTER COLUMN organization_id SET NOT NULL`,
        );

        c = await probe();
        expect(foreignKeyIndexProblems(c, {})).toEqual([]);
        expect(tenantTableProblems(c.tables)).toEqual([]);
      });
    });

    it("a dropped or changed hot-path index is reported", async () => {
      await inProbeSchema(async () => {
        await admin.query(
          `CREATE TABLE ${SCHEMA}.invites (organization_id uuid, email text, revoked_at timestamptz)`,
        );
        const expected = [
          {
            table: "invites",
            name: "invites_open_key",
            columns: ["organization_id", "email"],
            unique: true,
            predicate: "(revoked_at IS NULL)",
            usedBy: "probe",
          },
        ];
        expect(expectedIndexProblems((await probe()).indexes, expected)).toEqual([
          expect.stringMatching(/invites_open_key is missing/),
        ]);
        // Same name, but not unique and without the WHERE clause.
        await admin.query(
          `CREATE INDEX invites_open_key ON ${SCHEMA}.invites (organization_id, email)`,
        );
        expect(expectedIndexProblems((await probe()).indexes, expected)).toEqual([
          "invites_open_key: unique should be true.",
          "invites_open_key: WHERE clause is none, expected (revoked_at IS NULL).",
        ]);
        await admin.query(`DROP INDEX ${SCHEMA}.invites_open_key`);
        await admin.query(
          `CREATE UNIQUE INDEX invites_open_key ON ${SCHEMA}.invites (organization_id, email) WHERE revoked_at IS NULL`,
        );
        expect(expectedIndexProblems((await probe()).indexes, expected)).toEqual([]);
      });
    });
  });
});
