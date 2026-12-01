import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 8.5: listOrgCohorts (the organization-wide cohort list) against the real test database,
 * as the restricted app role.
 *
 * Organization A: programs P (active) and PA (archived later).
 *   K1 (P)  active,    starts -10 days: learners 2 active + 1 withdrawn, trainers 1 active + 1 removed
 *   K2 (P)  planned,   starts +30 days: no learners
 *   K3 (PA) completed, starts -100 days: 1 completed learner
 * Organization B: KB - must never appear for A.
 */
describe.skipIf(!hasTestDatabase)("organization cohort list (real database)", () => {
  let cohortsSvc: typeof import("@/server/training/cohorts");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const id = () => randomUUID();
  const mk = (label: string) => ({
    id: id(),
    sub: `t85-${run}-${label}`,
    email: `${label}.${run}@t85.example`,
    name: `T85 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    assessor: mk("assessor"),
    assessor2: mk("assessor2"),
    learner1: mk("learner1"),
    learner2: mk("learner2"),
    learner3: mk("learner3"),
    learner4: mk("learner4"),
    ownerB: mk("ownerb"),
  };
  type Key = keyof typeof U;
  const A = { id: id(), slug: `t85-${run}-a` };
  const B = { id: id(), slug: `t85-${run}-b` };
  const [P, PA, PB, K1, K2, K3, KB] = Array.from({ length: 7 }, id);
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);

  async function actor(u: Key, slug = A.slug) {
    const session = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
    const r = await access.evaluateOrgAccess(session, slug, "org:view");
    if (r.status !== "ok") throw new Error(`no access: ${r.status}`);
    return { user: r.user, org: r.org, role: r.role };
  }
  const ctx = (user: string, org: string) =>
    q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      user,
      org,
    ]);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    cohortsSvc = await import("@/server/training/cohorts");
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1, $2, $3, $4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id)
       VALUES ($1, $2, 'T85 A', $3), ($4, $5, 'T85 B', $6)`,
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.ownerB.id],
    );
    const member = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)", [
        org,
        user,
        role,
      ]);
    await member(A.id, U.owner.id, "owner");
    await member(A.id, U.assessor.id, "assessor");
    await member(A.id, U.assessor2.id, "assessor");
    for (const l of ["learner1", "learner2", "learner3", "learner4"] as const) {
      await member(A.id, U[l].id, "learner");
    }
    await member(B.id, U.ownerB.id, "owner");

    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1, $2, 'Forklift'), ($3, $2, 'Old program'), ($4, $5, 'Beta')",
      [P, A.id, PA, PB, B.id],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1, $5, $6, 'Spring', current_date - 10, current_date + 50, 'active'),
         ($2, $5, $6, 'Summer', current_date + 30, current_date + 90, 'planned'),
         ($3, $5, $7, 'Winter', current_date - 100, current_date - 40, 'active'),
         ($4, $8, $9, 'Beta cohort', current_date - 10, current_date + 50, 'active')`,
      [K1, K2, K3, KB, A.id, P, PA, B.id, PB],
    );
    await ctx(U.owner.id, A.id);
    const enroll = (cohort: string, user: string) =>
      q(
        "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1, $2, $3) RETURNING id",
        [A.id, cohort, user],
      ).then((r) => r.rows[0].id as string);
    await enroll(K1, U.learner1.id);
    await enroll(K1, U.learner2.id);
    const withdrawn = await enroll(K1, U.learner3.id);
    await q("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [withdrawn]);
    const finished = await enroll(K3, U.learner4.id);
    await q("UPDATE enrollments SET status = 'completed' WHERE id = $1", [finished]);
    await q("UPDATE cohorts SET status = 'completed' WHERE id = $1", [K3]);
    await q("UPDATE programs SET status = 'archived' WHERE id = $1", [PA]);
    await q(
      "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3), ($1, $2, $4)",
      [A.id, K1, U.assessor.id, U.assessor2.id],
    );
    await q(
      "UPDATE cohort_trainers SET status = 'archived' WHERE cohort_id = $1 AND user_id = $2",
      [K1, U.assessor2.id],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t85-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  it("lists every cohort of the organization, newest start first, with program and counts", async () => {
    const list = await cohortsSvc.listOrgCohorts(await actor("owner"));
    expect(list.map((c) => c.name)).toEqual(["Summer", "Spring", "Winter"]);
    expect(list.find((c) => c.id === K1)).toEqual({
      id: K1,
      name: "Spring",
      status: "active",
      startDate: expect.any(String),
      endDate: expect.any(String),
      program: { id: P, name: "Forklift", status: "active" },
      activeLearners: 2, // the withdrawn learner is not counted
      trainers: 1, // the removed trainer is not counted
    });
    expect(list.find((c) => c.id === K2)).toMatchObject({
      status: "planned",
      activeLearners: 0,
      trainers: 0,
    });
    expect(list.find((c) => c.id === K3)).toMatchObject({
      status: "completed",
      activeLearners: 0, // completed, not active
      program: { name: "Old program", status: "archived" },
    });
  });

  it("never includes another organization's cohorts", async () => {
    expect((await cohortsSvc.listOrgCohorts(await actor("owner"))).map((c) => c.id)).not.toContain(
      KB,
    );
    expect(
      (await cohortsSvc.listOrgCohorts(await actor("ownerB", B.slug))).map((c) => c.id),
    ).toEqual([KB]);
  });

  it("assessors see the whole organization's list (decision D)", async () => {
    expect(await cohortsSvc.listOrgCohorts(await actor("assessor"))).toHaveLength(3);
  });

  it("a learner calling it directly gets only their own cohort and no one else's data (RLS)", async () => {
    // The page refuses learners (cohorts:view). Even so, RLS limits a direct call to the cohort
    // the learner is enrolled in, counting only their OWN enrollment and no trainers.
    const list = await cohortsSvc.listOrgCohorts(await actor("learner1"));
    expect(list.map((c) => c.id)).toEqual([K1]);
    expect(list[0]).toMatchObject({ activeLearners: 1, trainers: 0 });
  });

  it("filters by status and by program", async () => {
    const owner = await actor("owner");
    expect(
      (await cohortsSvc.listOrgCohorts(owner, { status: "planned" })).map((c) => c.id),
    ).toEqual([K2]);
    expect((await cohortsSvc.listOrgCohorts(owner, { programId: PA })).map((c) => c.id)).toEqual([
      K3,
    ]);
    expect(
      (await cohortsSvc.listOrgCohorts(owner, { status: "active", programId: P })).map((c) => c.id),
    ).toEqual([K1]);
    // Another organization's program id simply matches nothing.
    expect(await cohortsSvc.listOrgCohorts(owner, { programId: PB })).toEqual([]);
  });

  it("invalid filter values from the URL fall back to 'all' instead of failing", async () => {
    const owner = await actor("owner");
    const all = await cohortsSvc.listOrgCohorts(owner);
    const bad = cohortsSvc.orgCohortFilterSchema.parse({
      status: "bogus",
      programId: "not-a-uuid",
    });
    expect(bad).toEqual({ status: "all", programId: undefined });
    expect((await cohortsSvc.listOrgCohorts(owner, bad)).map((c) => c.id)).toEqual(
      all.map((c) => c.id),
    );
  });
});
