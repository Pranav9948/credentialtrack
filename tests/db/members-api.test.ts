import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, USERS, hasTestDatabase } from "./test-db";

/**
 * GET /api/v1/orgs/{slug}/members end to end: real route, apiRoute, service and the real test
 * database as the restricted app role. Own users and organizations only.
 */
describe.skipIf(!hasTestDatabase)("members API (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let routes: Record<string, Record<string, Handler>>;
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mkUser = (label: string) => {
    const sub = `t6m-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `M ${label}` };
  };
  type User = ReturnType<typeof mkUser>;
  const STAFF = ["owner", "admin", "coordinator", "assessor"] as const;
  const U = Object.fromEntries(STAFF.map((r) => [r, mkUser(r)])) as Record<
    (typeof STAFF)[number],
    User
  >;
  const L1 = mkUser("learner1");
  const L2 = mkUser("learner2");
  const B_COORD = mkUser("b-coord");
  const B_LEARNER = mkUser("b-learner");
  const ALL = [...Object.values(U), L1, L2, B_COORD, B_LEARNER];
  const A = { id: randomUUID(), slug: `t6m-${run}-a` };
  const B = { id: randomUUID(), slug: `t6m-${run}-b` };
  const COHORT = randomUUID();

  /** Parsed JSON. Loosely typed on purpose: the tests check its shape explicitly. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Json = Record<string, any>;

  async function call(
    route: string,
    method: string,
    o: {
      as: User | typeof USERS.pat | null;
      slug?: string;
      query?: string;
      params?: Record<string, string>;
      body?: unknown;
    },
  ) {
    const headers = new Headers();
    if (o.as) {
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({
          user: { sub: o.as.sub, email: o.as.email, name: o.as.name, dbUserId: o.as.id },
        }),
      );
      headers.set("cookie", `ct_session=${cookies.ct_session}`);
    }
    if (o.body !== undefined) headers.set("content-type", "application/json");
    const req = new NextRequest(`http://localhost:3000/api/v1/x${o.query ?? ""}`, {
      method,
      headers,
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    const res = await routes[route][method](req, {
      params: Promise.resolve({ slug: o.slug ?? A.slug, ...(o.params ?? {}) }),
    });
    return { status: res.status, body: (await res.json()) as Json };
  }
  const members = (as: User | typeof USERS.pat | null, query = "", slug = A.slug) =>
    call("members", "GET", { as, query, slug });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    routes = {
      members: await import("@/app/api/v1/orgs/[slug]/members/route"),
      enrol: await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/enrollments/route"),
    } as unknown as Record<string, Record<string, Handler>>;
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    for (const u of ALL) {
      await admin.query("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    for (const o of [A, B]) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'Members Org',$3)",
        [o.id, o.slug, U.owner.id],
      );
    }
    const member = (o: { id: string }, u: { id: string }, role: string) =>
      admin.query("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        u.id,
        role,
      ]);
    for (const r of STAFF) await member(A, U[r], r);
    await member(A, L1, "learner");
    await member(A, L2, "learner");
    await admin.query(
      "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
      [A.id, L2.id],
    );
    await member(B, U.owner, "owner");
    await member(B, B_COORD, "coordinator");
    await member(B, B_LEARNER, "learner");
    const programId = randomUUID();
    await admin.query(
      "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,'P',$3)",
      [programId, A.id, U.owner.id],
    );
    await admin.query(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'C','2027-01-01','2027-06-30','active')`,
      [COHORT, A.id, programId],
    );
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [ALL.map((u) => u.id)]);
    await admin.end();
    await client.closeDb();
  });

  it.each(STAFF)(
    "%s sees the organization's members with exactly the public fields",
    async (role) => {
      const res = await members(U[role]);
      expect(res.status).toBe(200);
      const rows = res.body.data as Json[];
      expect(rows.map((r) => r.userId).sort()).toEqual(
        [...Object.values(U), L1, L2].map((u) => u.id).sort(),
      );
      for (const r of rows)
        expect(Object.keys(r).sort()).toEqual(["email", "name", "role", "status", "userId"]);
      expect(rows.find((r) => r.userId === L1.id)).toEqual({
        userId: L1.id,
        name: L1.name,
        email: L1.email,
        role: "learner",
        status: "active",
      });
    },
  );

  it("learners get 403", async () => {
    const res = await members(L1);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it.each<[string, User | typeof USERS.pat | null, string, number]>([
    ["not signed in", null, A.slug, 401],
    ["member of another organization", B_COORD, A.slug, 404],
    ["Platform Admin (not a member)", USERS.pat, A.slug, 404],
    ["unknown organization", U.owner, `nope-${run}`, 404],
  ])("%s -> %i", async (_label, who, slug, status) => {
    expect((await members(who, "", slug)).status).toBe(status);
  });

  it("never includes another organization's members", async () => {
    const a = ((await members(U.owner)).body.data as Json[]).map((r) => r.userId);
    expect(a).not.toContain(B_COORD.id);
    expect(a).not.toContain(B_LEARNER.id);
    // The owner of both organizations sees B's members only through B's slug.
    const b = ((await members(U.owner, "", B.slug)).body.data as Json[]).map((r) => r.userId);
    expect(b.sort()).toEqual([U.owner.id, B_COORD.id, B_LEARNER.id].sort());
  });

  it("?role= filters by role; disabled members are listed with their status", async () => {
    const learners = (await members(U.coordinator, "?role=learner")).body.data as Json[];
    expect(learners.map((r) => [r.userId, r.status]).sort()).toEqual(
      [
        [L1.id, "active"],
        [L2.id, "disabled"],
      ].sort(),
    );
    const assessors = (await members(U.coordinator, "?role=assessor")).body.data as Json[];
    expect(assessors.map((r) => r.userId)).toEqual([U.assessor.id]);
  });

  it.each([
    ["unknown role", "?role=superadmin"],
    ["unknown parameter", "?limit=10"],
    ["repeated role", "?role=learner&role=owner"],
  ])("invalid query (%s) -> 400 without echoing the value", async (_label, query) => {
    const res = await members(U.owner, query);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(res.body)).not.toContain("superadmin");
  });

  it("the returned userId works with the enrollment endpoint", async () => {
    const learner = ((await members(U.coordinator, "?role=learner")).body.data as Json[]).find(
      (r) => r.status === "active",
    )!;
    const res = await call("enrol", "POST", {
      as: U.coordinator,
      params: { cohortId: COHORT },
      body: { userId: learner.userId },
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ userId: L1.id, cohortId: COHORT, status: "active" });
  });
});
