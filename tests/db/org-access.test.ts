import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORGS, TEST_DB, USERS, hasTestDatabase } from "./test-db";

/**
 * findMembership() + evaluateOrgAccess() against the real test database, as the
 * restricted app role (RLS active). Synthetic fixtures from test-db.ts.
 */
describe.skipIf(!hasTestDatabase)("organization access lookup (app role, real database)", () => {
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const SUSPENDED = { id: "00000000-0000-4000-8000-000000001099", slug: "dormant-academy" };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    // A suspended organization where Casey is owner, and a disabled membership for Priya.
    await admin.query(
      "INSERT INTO organizations (id, slug, name, status, created_by_user_id) VALUES ($1,$2,'Dormant Academy','suspended',$3) ON CONFLICT DO NOTHING",
      [SUSPENDED.id, SUSPENDED.slug, USERS.casey.id],
    );
    await admin.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner'), ($1,$3,'admin') ON CONFLICT DO NOTHING",
      [SUSPENDED.id, USERS.casey.id, USERS.priya.id],
    );
    await admin.query(
      "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
      [SUSPENDED.id, USERS.priya.id],
    );
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = $1", [SUSPENDED.id]);
    await admin.end();
    await client.getDb().$client.end();
  });

  const lookup = (user: keyof typeof USERS, slug: string) =>
    access.findMembership(USERS[user].id, slug);

  it("finds the caller's own active membership and role", async () => {
    expect(await lookup("priya", "northwind")).toEqual({
      org: {
        id: ORGS.northwind.id,
        slug: "northwind",
        name: ORGS.northwind.name,
        status: "active",
      },
      role: "admin",
    });
    expect((await lookup("sam", "acme"))?.role).toBe("learner");
  });

  it("returns null for another tenant's organization", async () => {
    expect(await lookup("priya", "acme")).toBeNull();
    expect(await lookup("sam", "northwind")).toBeNull();
  });

  it("returns null for an unknown organization (same as not a member)", async () => {
    expect(await lookup("priya", "no-such-org")).toBeNull();
  });

  it("does not give a Platform Admin organization access without membership", async () => {
    expect(await lookup("pat", "northwind")).toBeNull();
  });

  it("ignores disabled memberships", async () => {
    expect(await lookup("priya", SUSPENDED.slug)).toBeNull();
  });

  it("reports a suspended organization to its member", async () => {
    expect((await lookup("casey", SUSPENDED.slug))?.org.status).toBe("suspended");
  });

  it("end to end: the decision for real users and roles", async () => {
    const sessionFor = (user: keyof typeof USERS) =>
      helpers.makeSession({
        user: {
          sub: USERS[user].sub,
          email: USERS[user].email,
          name: USERS[user].name,
          dbUserId: USERS[user].id,
        },
      });
    const decide = (
      user: keyof typeof USERS,
      slug: string,
      permission: "org:view" | "members:manage",
    ) => access.evaluateOrgAccess(sessionFor(user), slug, permission).then((r) => r.status);

    expect(await decide("priya", "northwind", "members:manage")).toBe("ok");
    expect(await decide("casey", "northwind", "members:manage")).toBe("forbidden");
    expect(await decide("sam", "acme", "org:view")).toBe("ok");
    expect(await decide("sam", "acme", "members:manage")).toBe("forbidden");
    expect(await decide("priya", "acme", "org:view")).toBe("not-found");
    expect(await decide("casey", SUSPENDED.slug, "org:view")).toBe("suspended");
    expect(await decide("pat", "acme", "org:view")).toBe("not-found");
  });
});
