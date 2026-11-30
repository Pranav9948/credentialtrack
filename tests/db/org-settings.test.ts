import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, USERS, asApp, attempt, hasTestDatabase, type Ctx } from "./test-db";

/**
 * Organization settings (Stage 7.1) against the real test database as the restricted app role:
 * who may change the name and contact details, the fixed slug, CHECKs and the service + audit.
 * Own users and organization only.
 */
describe.skipIf(!hasTestDatabase)("organization settings (app role, real database)", () => {
  let admin: pg.Client;
  let settings: typeof import("@/server/orgs/settings");
  let client: typeof import("@/server/db/client");

  const run = randomUUID().slice(0, 6);
  const ROLES = ["owner", "admin", "coordinator", "assessor", "learner"] as const;
  const U = Object.fromEntries(
    ROLES.map((r) => [r, { id: randomUUID(), sub: `t71-${run}-${r}` }]),
  ) as Record<(typeof ROLES)[number], { id: string; sub: string }>;
  const ORG = { id: randomUUID(), slug: `t71-${run}` };
  const inOrg = (u: { id: string }): Ctx => ({ userId: u.id, orgId: ORG.id });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    settings = await import("@/server/orgs/settings");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    for (const u of Object.values(U)) {
      await admin.query("INSERT INTO users (id, cognito_sub, name) VALUES ($1,$2,'T71')", [
        u.id,
        u.sub,
      ]);
    }
    await admin.query(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'Settings Org',$3)",
      [ORG.id, ORG.slug, U.owner.id],
    );
    for (const r of ROLES) {
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)",
        [ORG.id, U[r].id, r],
      );
    }
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = $1", [ORG.id]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [Object.values(U).map((u) => u.id)]);
    await admin.end();
    await client.closeDb();
  });

  it("the app role can update exactly name, status and the two contact fields - never the slug", async () => {
    const { rows } = await admin.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'organizations'
          AND has_column_privilege('credentialtrack_app', 'public.organizations', column_name, 'UPDATE')
        ORDER BY column_name`,
    );
    expect(rows.map((r) => r.column_name)).toEqual([
      "contact_email",
      "contact_phone",
      "name",
      "status",
    ]);
  });

  it.each(ROLES)(
    "%s: may change the name and contact details only as owner or admin",
    async (role) => {
      const allowed = role === "owner" || role === "admin";
      await asApp(inOrg(U[role]), async (db) => {
        for (const sql of [
          "UPDATE organizations SET name = 'Renamed' WHERE id = $1",
          "UPDATE organizations SET contact_email = 'office@example.com' WHERE id = $1",
          "UPDATE organizations SET contact_phone = '+61 2 9000 0000' WHERE id = $1",
        ]) {
          // Owner/admin: one row changes. Everyone else: RLS hides the row from UPDATE, so
          // nothing changes (no error) - the guard is the second lock behind that.
          await db.query("SAVEPOINT s");
          const result = await db.query(sql, [ORG.id]);
          expect(result.rowCount).toBe(allowed ? 1 : 0);
          await db.query("ROLLBACK TO SAVEPOINT s");
        }
      });
    },
  );

  it("nobody can change the slug, not even the owner", async () => {
    await asApp(inOrg(U.owner), async (db) => {
      expect(
        (
          await attempt(db, "UPDATE organizations SET slug = $2 WHERE id = $1", [
            ORG.id,
            `${ORG.slug}-x`,
          ])
        )?.code,
      ).toBe("42501");
    });
  });

  it("a Platform Admin can still suspend, but cannot change name or contact details", async () => {
    const pa: Ctx = { userId: USERS.pat.id, orgId: ORG.id };
    await asApp(pa, async (db) => {
      for (const sql of [
        "UPDATE organizations SET name = 'By admin' WHERE id = $1",
        "UPDATE organizations SET contact_email = 'admin@example.com' WHERE id = $1",
        "UPDATE organizations SET contact_phone = '123456' WHERE id = $1",
      ]) {
        expect((await attempt(db, sql, [ORG.id]))?.code).toBe("42501");
      }
      expect(
        await attempt(db, "UPDATE organizations SET status = 'suspended' WHERE id = $1", [ORG.id]),
      ).toBeNull();
    });
  });

  it.each([
    ["contact_email", "not-an-email", "organizations_contact_email_format"],
    ["contact_phone", "12-34", "organizations_contact_phone_format"],
    ["contact_phone", "call me maybe", "organizations_contact_phone_format"],
  ])("the database refuses %s = %j", async (column, value, constraint) => {
    await asApp(inOrg(U.owner), async (db) => {
      const error = await attempt(db, `UPDATE organizations SET ${column} = $2 WHERE id = $1`, [
        ORG.id,
        value,
      ]);
      expect(error?.code).toBe("23514");
      expect(error?.message).toMatch(constraint);
    });
  });

  it("service: saves only changed fields and audits their names (not values)", async () => {
    const caller = { user: { id: U.admin.id }, org: { id: ORG.id } };
    const before = await settings.getOrgSettings(caller);
    expect(before).toEqual({
      name: "Settings Org",
      slug: ORG.slug,
      contactEmail: null,
      contactPhone: null,
    });

    const saved = await settings.updateOrgSettings(caller, {
      name: "Settings Org",
      contactEmail: "office@example.com",
      contactPhone: "+61 2 9000 0000",
    });
    expect(saved.changed).toEqual(["contactEmail", "contactPhone"]);
    expect(saved.settings).toMatchObject({
      contactEmail: "office@example.com",
      contactPhone: "+61 2 9000 0000",
    });

    const again = await settings.updateOrgSettings(caller, {
      name: "Settings Org",
      contactEmail: "office@example.com",
      contactPhone: "+61 2 9000 0000",
    });
    expect(again.changed).toEqual([]); // no-op: nothing written, nothing audited

    const { rows } = await admin.query(
      "SELECT actor_user_id, details FROM audit_events WHERE organization_id = $1 AND action = 'organization.updated'",
      [ORG.id],
    );
    expect(rows).toEqual([
      { actor_user_id: U.admin.id, details: { fields: ["contactEmail", "contactPhone"] } },
    ]);
    expect(JSON.stringify(rows)).not.toContain("office@example.com");

    // Clearing a field stores NULL.
    const cleared = await settings.updateOrgSettings(caller, {
      name: "Settings Org",
      contactEmail: null,
      contactPhone: "+61 2 9000 0000",
    });
    expect(cleared.settings.contactEmail).toBeNull();
  });

  it("service as a coordinator: the database refuses the change", async () => {
    const caller = { user: { id: U.coordinator.id }, org: { id: ORG.id } };
    await expect(
      settings.updateOrgSettings(caller, { name: "Nope", contactEmail: null, contactPhone: null }),
    ).rejects.toThrow();
  });
});
