import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ErrorResponseBody } from "@/server/errors";
import type { Me } from "@/server/users/me";
import { ORGS, TEST_DB, USERS, hasTestDatabase } from "./test-db";

/**
 * GET /api/v1/me end to end: real route handler + wrapper + service, against the real test
 * database as the restricted app role (RLS active). Synthetic data only.
 *
 * Own fixtures (Morgan and three organizations) so that changes here never affect other test
 * files running at the same time. Seeded users are only read.
 */
describe.skipIf(!hasTestDatabase)("GET /api/v1/me (app role, real database)", () => {
  let route: typeof import("@/app/api/v1/me/route");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, "0")}`;
  const MORGAN = {
    id: id("e1"),
    sub: "sub-morgan-me",
    email: "morgan@me-test.example",
    name: "Morgan Metest",
  };
  const ACADEMY = { id: id("1201"), slug: "me-test-academy", name: "Me-Test Academy" }; // assessor
  const SLEEPY = { id: id("1202"), slug: "me-test-sleepy", name: "Me-Test Sleepy" }; // suspended
  const FORMER = { id: id("1203"), slug: "me-test-former", name: "Me-Test Former" }; // disabled

  const ctx = { params: Promise.resolve({}) };

  type User = { id: string; sub: string; email: string; name: string };
  async function get(user: User, search = "") {
    const cookies = await helpers.sessionCookie(
      helpers.makeSession({
        user: { sub: user.sub, email: user.email, name: user.name, dbUserId: user.id },
      }),
    );
    const res = await route.GET(helpers.makeRequest(`/api/v1/me${search}`, { cookies }), ctx);
    return { res, body: (await res.json()) as { data: Me; error: ErrorResponseBody["error"] } };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    route = await import("@/app/api/v1/me/route");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    await admin.query(
      "INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [MORGAN.id, MORGAN.sub, MORGAN.email, MORGAN.name],
    );
    for (const [org, status] of [
      [ACADEMY, "active"],
      [SLEEPY, "suspended"],
      [FORMER, "active"],
    ] as const) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, status, created_by_user_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        [org.id, org.slug, org.name, status, USERS.alex.id],
      );
      // Alex owns each one, so Morgan is never the last owner.
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner') ON CONFLICT DO NOTHING",
        [org.id, USERS.alex.id],
      );
    }
    await admin.query(
      `INSERT INTO memberships (organization_id, user_id, role) VALUES
       ($1,$4,'assessor'), ($2,$4,'learner'), ($3,$4,'coordinator') ON CONFLICT DO NOTHING`,
      [ACADEMY.id, SLEEPY.id, FORMER.id, MORGAN.id],
    );
    await admin.query(
      "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
      [FORMER.id, MORGAN.id],
    );
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [
      [ACADEMY.id, SLEEPY.id, FORMER.id],
    ]);
    await admin.query("DELETE FROM users WHERE id = $1", [MORGAN.id]);
    await admin.end();
    await client.getDb().$client.end();
  });

  it("returns exactly the safe user fields and the active memberships (disabled left out)", async () => {
    const { res, body } = await get(MORGAN);
    expect(res.status).toBe(200);
    expect(body).toEqual({
      data: {
        user: { id: MORGAN.id, email: MORGAN.email, name: MORGAN.name, isPlatformAdmin: false },
        organizations: [
          {
            ...ACADEMY,
            status: "active",
            role: "assessor",
            permissions: [
              "org:view",
              "members:view",
              "programs:view",
              "cohorts:view",
              "enrollments:view",
              "hours:approve",
              "assessments:conduct",
            ],
          },
          // Suspended: listed so the UI can explain, but with no permissions.
          { ...SLEEPY, status: "suspended", role: "learner", permissions: [] },
        ],
        activeOrganization: null,
      },
    });
  });

  it("never returns the Cognito sub, tokens or other users' data", async () => {
    const { res, body } = await get(MORGAN);
    const text = JSON.stringify(body);
    for (const bad of [
      MORGAN.sub,
      "synthetic-access-token",
      "synthetic-refresh-token",
      "accessToken",
      "refreshToken",
      '"sub":',
      "cognito",
      USERS.alex.email,
      USERS.alex.id,
    ]) {
      expect(text).not.toContain(bad);
    }
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("?org=<own active org> -> activeOrganization with role and permissions", async () => {
    const { res, body } = await get(MORGAN, "?org=ME-TEST-ACADEMY"); // slug case does not matter
    expect(res.status).toBe(200);
    expect(body.data.activeOrganization).toEqual({
      ...ACADEMY,
      status: "active",
      role: "assessor",
      permissions: [
        "org:view",
        "members:view",
        "programs:view",
        "cohorts:view",
        "enrollments:view",
        "hours:approve",
        "assessments:conduct",
      ],
    });
  });

  it("another organization, a nonexistent one and a disabled membership all look the same (404)", async () => {
    const responses = await Promise.all(
      ["acme", "no-such-org", FORMER.slug, "!!bad!!"].map((slug) => get(MORGAN, `?org=${slug}`)),
    );
    for (const { res, body } of responses) {
      expect(res.status).toBe(404);
      expect(body.error).toMatchObject({ code: "NOT_FOUND", message: "Organization not found." });
      expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId"]);
    }
  });

  it("?org=<suspended org> -> 403", async () => {
    const { res, body } = await get(MORGAN, `?org=${SLEEPY.slug}`);
    expect(res.status).toBe(403);
    expect(body.error).toMatchObject({
      code: "FORBIDDEN",
      message: "This organization is suspended.",
    });
  });

  it("Platform Admin: flag shown, but no organization access without membership", async () => {
    const me = await get(USERS.pat);
    expect(me.body.data.user).toEqual({
      id: USERS.pat.id,
      email: USERS.pat.email,
      name: USERS.pat.name,
      isPlatformAdmin: true,
    });
    expect(me.body.data.organizations).toEqual([]);
    for (const slug of ["northwind", "acme", ACADEMY.slug]) {
      const { res } = await get(USERS.pat, `?org=${slug}`);
      expect(res.status).toBe(404);
    }
  });

  it("each seeded user sees their own role, and learners get learner permissions", async () => {
    const priya = await get(USERS.priya, "?org=northwind");
    expect(priya.body.data.activeOrganization).toMatchObject({
      id: ORGS.northwind.id,
      role: "admin",
    });
    expect(priya.body.data.organizations).toContainEqual(
      expect.objectContaining({ id: ORGS.northwind.id, role: "admin" }),
    );
    expect(priya.body.data.organizations).not.toContainEqual(
      expect.objectContaining({ id: ORGS.acme.id }),
    );

    const sam = await get(USERS.sam, "?org=acme");
    expect(sam.body.data.activeOrganization).toMatchObject({
      role: "learner",
      permissions: ["org:view", "hours:submit-own", "records:view-own"],
    });
  });

  it("reads user details fresh from the database, not from the session cookie", async () => {
    await admin.query("UPDATE users SET name = 'Morgan Renamed' WHERE id = $1", [MORGAN.id]);
    try {
      const { body } = await get(MORGAN); // the session cookie still says "Morgan Metest"
      expect(body.data.user.name).toBe("Morgan Renamed");
    } finally {
      await admin.query("UPDATE users SET name = $2 WHERE id = $1", [MORGAN.id, MORGAN.name]);
    }
  });

  it("a session for a user row that no longer exists -> 401", async () => {
    const ghost = { id: id("e9"), sub: "sub-ghost", email: "ghost@example.com", name: "Ghost" };
    const { res, body } = await get(ghost);
    expect(res.status).toBe(401);
    expect(body.error.code).toBe("UNAUTHENTICATED");
  });
});
