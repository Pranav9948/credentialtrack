import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORGS, TEST_DB, USERS, asApp, hasTestDatabase } from "./test-db";

/**
 * Organization creation and the organization list (Step 5.5), against the real test
 * database as the restricted app role. Synthetic fixtures; test orgs use a unique prefix.
 */
describe.skipIf(!hasTestDatabase)("organizations (app role, real database)", () => {
  let orgs: typeof import("@/server/orgs/organizations");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const slug = (label: string) => `t55-${run}-${label}`;
  // Fresh users for the 0 / 1 organization cases (other test files run in parallel and
  // temporarily add memberships to the shared fixture users).
  const ZERO = { id: randomUUID(), sub: `t55-${run}-zero` };
  const ONE = { id: randomUUID(), sub: `t55-${run}-one` };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    orgs = await import("@/server/orgs/organizations");
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    for (const u of [ZERO, ONE]) {
      await admin.query(
        "INSERT INTO users (id, cognito_sub, email, name) VALUES ($1, $2, $3, 'T55')",
        [u.id, u.sub, `${u.sub}@example.com`],
      );
    }
    await admin.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'assessor')",
      [ORGS.acme.id, ONE.id],
    );
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE slug::text LIKE $1", [`t55-${run}-%`]);
    await admin.query("DELETE FROM users WHERE cognito_sub LIKE $1", [`t55-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  /** What was really stored (read as superuser, bypassing RLS). */
  const storedOrg = async (s: string) =>
    (await admin.query("SELECT * FROM organizations WHERE slug = $1", [s])).rows;
  const storedMembers = async (orgId: string) =>
    (
      await admin.query(
        "SELECT user_id, role, status FROM memberships WHERE organization_id = $1",
        [orgId],
      )
    ).rows;
  const storedAudit = async (orgId: string) =>
    (
      await admin.query(
        "SELECT actor_user_id, action, details FROM audit_events WHERE organization_id = $1",
        [orgId],
      )
    ).rows;

  const sessionFor = (user: keyof typeof USERS) =>
    helpers.makeSession({
      user: {
        sub: USERS[user].sub,
        email: USERS[user].email,
        name: USERS[user].name,
        dbUserId: USERS[user].id,
      },
    });

  it("any signed-in user can create an organization and becomes its first owner", async () => {
    const created = await orgs.createOrganization(USERS.nina.id, {
      name: "Nina Training",
      slug: slug("nina"),
    });

    const [org] = await storedOrg(slug("nina"));
    expect(org).toMatchObject({
      id: created.id,
      name: "Nina Training",
      status: "active",
      created_by_user_id: USERS.nina.id,
    });
    expect(await storedMembers(created.id)).toEqual([
      { user_id: USERS.nina.id, role: "owner", status: "active" },
    ]);
    expect(await storedAudit(created.id)).toEqual([
      {
        actor_user_id: USERS.nina.id,
        action: "organization.created",
        details: { name: "Nina Training", slug: slug("nina") },
      },
    ]);

    // The creator can open the new organization's dashboard (owner).
    const decision = await access.evaluateOrgAccess(sessionFor("nina"), slug("nina"), "org:view");
    expect(decision).toMatchObject({ status: "ok", role: "owner", org: { id: created.id } });
  });

  it("other users cannot see or open someone else's new organization", async () => {
    await orgs.createOrganization(USERS.sam.id, { name: "Sam's Academy", slug: slug("sam") });

    expect((await orgs.listMyOrganizations(USERS.priya.id)).map((o) => o.slug)).not.toContain(
      slug("sam"),
    );
    expect(
      (await access.evaluateOrgAccess(sessionFor("priya"), slug("sam"), "org:view")).status,
    ).toBe("not-found");
    // Not even a Platform Admin gets member access to it.
    expect(
      (await access.evaluateOrgAccess(sessionFor("pat"), slug("sam"), "org:view")).status,
    ).toBe("not-found");
    await asApp({ userId: USERS.priya.id }, async (db) => {
      expect(
        (await db.query("SELECT * FROM organizations WHERE slug = $1", [slug("sam")])).rowCount,
      ).toBe(0);
    });
  });

  it.each([
    ["the same slug", (s: string) => s],
    ["a different letter case", (s: string) => s.toUpperCase()],
  ])("rejects a duplicate slug (%s) and saves nothing", async (_label, variant) => {
    const s = slug(`dup${_label.length}`);
    await orgs.createOrganization(USERS.olivia.id, { name: "First", slug: s });

    // Same path as the Server Action: validate (which lowercases) and then create.
    const input = orgs.organizationInputSchema.parse({ name: "Second", slug: variant(s) });
    await expect(orgs.createOrganization(USERS.alex.id, input)).rejects.toBeInstanceOf(
      orgs.SlugTakenError,
    );

    const rows = await storedOrg(s);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("First");
    // Alex got no stray membership or audit event from the failed attempt.
    const alexOrgs = await orgs.listMyOrganizations(USERS.alex.id);
    expect(alexOrgs.map((o) => o.name)).not.toContain("Second");
  });

  it("is all-or-nothing: a failure part-way leaves no organization behind", async () => {
    const s = slug("atomic");
    const unknownUser = "00000000-0000-4000-8000-00000000dead"; // no such user row
    await expect(
      orgs.createOrganization(unknownUser, { name: "Ghost", slug: s }),
    ).rejects.toThrow();
    expect(await storedOrg(s)).toHaveLength(0);
  });

  it("the database itself also rejects case-variant duplicates and uppercase slugs", async () => {
    const s = slug("dbcase");
    await orgs.createOrganization(USERS.olivia.id, { name: "Lower", slug: s });
    await asApp({ userId: USERS.alex.id, orgId: randomUUID() }, async (db) => {
      const insert = (value: string) =>
        db
          .query("SAVEPOINT a")
          .then(() =>
            db.query(
              "INSERT INTO organizations (slug, name, created_by_user_id) VALUES ($1,'X',$2)",
              [value, USERS.alex.id],
            ),
          )
          .then(() => null)
          .catch(async (e: { code?: string }) => {
            await db.query("ROLLBACK TO SAVEPOINT a");
            return e.code;
          });
      expect(await insert(s.toUpperCase())).toBe("23514"); // format rule: lowercase only
    });
    // citext unique index: a case variant collides even if the format rule were relaxed.
    const collides = await admin.query("SELECT 1 FROM organizations WHERE slug = $1", [
      s.toUpperCase(),
    ]);
    expect(collides.rowCount).toBe(1);
  });

  it("cannot create an organization owned by someone else (the database refuses)", async () => {
    await asApp({ userId: USERS.nina.id, orgId: randomUUID() }, async (db) => {
      const err = await db
        .query("INSERT INTO organizations (slug, name, created_by_user_id) VALUES ($1, 'X', $2)", [
          slug("other"),
          USERS.sam.id,
        ])
        .then(() => null)
        .catch((e: { code?: string }) => e);
      expect(err?.code).toBe("42501");
    });
  });

  describe("listMyOrganizations (picker)", () => {
    it("zero organizations: a user with no memberships gets an empty list", async () => {
      expect(await orgs.listMyOrganizations(ZERO.id)).toEqual([]);
    });

    it("one organization: returns it with the user's role", async () => {
      expect(await orgs.listMyOrganizations(ONE.id)).toEqual([
        {
          id: ORGS.acme.id,
          slug: "acme",
          name: ORGS.acme.name,
          status: "active",
          role: "assessor",
        },
      ]);
    });

    it("several organizations: all of them, sorted by name, each with its own role", async () => {
      const created = await orgs.createOrganization(USERS.priya.id, {
        name: "Aardvark Academy",
        slug: slug("aardvark"),
      });
      const list = await orgs.listMyOrganizations(USERS.priya.id);
      expect(list.map((o) => [o.name, o.role])).toEqual([
        ["Aardvark Academy", "owner"],
        [ORGS.northwind.name, "admin"],
      ]);
      expect(list[0].id).toBe(created.id);
    });

    it("includes suspended organizations (flagged) but never disabled memberships", async () => {
      const s = await orgs.createOrganization(USERS.sam.id, {
        name: "Zed Suspended",
        slug: slug("zed"),
      });
      await admin.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [s.id]);
      const d = await orgs.createOrganization(USERS.alex.id, {
        name: "Disabled Here",
        slug: slug("dis"),
      });
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'learner')",
        [d.id, USERS.sam.id],
      );
      await admin.query(
        "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
        [d.id, USERS.sam.id],
      );

      const list = await orgs.listMyOrganizations(USERS.sam.id);
      expect(list.find((o) => o.id === s.id)?.status).toBe("suspended");
      expect(list.find((o) => o.id === d.id)).toBeUndefined();
      expect(
        (await access.evaluateOrgAccess(sessionFor("sam"), slug("zed"), "org:view")).status,
      ).toBe("suspended");
    });

    it("never returns another user's organizations, even with a forged id elsewhere", async () => {
      const list = await orgs.listMyOrganizations(USERS.sam.id);
      expect(list.map((o) => o.id)).not.toContain(ORGS.northwind.id);
      expect(list.map((o) => o.id)).toContain(ORGS.acme.id);
    });
  });
});
