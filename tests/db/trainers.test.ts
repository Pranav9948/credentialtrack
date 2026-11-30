import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Trainer assignments (Stage 7.6), real database, restricted app role: actions with the real
 * permission decision, the services, RLS, privileges, guard (only active assessors, open
 * cohorts), automatic removal on role change / disable / member removal, cross-org denial.
 */
let currentSession: Session | null = null;
vi.mock("@/server/authz/org-access", async (orig) => {
  const actual = await orig<typeof import("@/server/authz/org-access")>();
  return {
    ...actual,
    checkOrgPermission: vi.fn((slug: string, p: Parameters<typeof actual.evaluateOrgAccess>[2]) =>
      actual.evaluateOrgAccess(currentSession, slug, p),
    ),
  };
});
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));

describe.skipIf(!hasTestDatabase)("cohort trainers (real database)", () => {
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let memberActions: typeof import("@/app/org/[slug]/members/actions");
  let trainers: typeof import("@/server/training/trainers");
  let views: typeof import("@/server/training/views");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t76-${run}-${label}`,
    email: `${label}.${run}@t76.example`,
    name: `T76 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    assessor2: mk("assessor2"),
    assessor3: mk("assessor3"),
    learner: mk("learner"),
    otherOwner: mk("otherowner"),
    otherAssessor: mk("otherassessor"),
  };
  type Key = keyof typeof U;
  const A = { id: randomUUID(), slug: `t76-${run}-a` };
  const B = { id: randomUUID(), slug: `t76-${run}-b` };
  const P = randomUUID();
  const C = randomUUID(); // active cohort in A
  const CDONE = randomUUID(); // completed cohort in A
  const PB = randomUUID();
  const CB = randomUUID(); // cohort in B
  const idle = { status: "idle" as const };
  const fd = (fields: Record<string, string> = {}) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const as = (u: Key) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  async function actor(u: Key, slug = A.slug) {
    as(u);
    const r = await access.evaluateOrgAccess(currentSession, slug, "org:view");
    if (r.status !== "ok") throw new Error(`no access: ${r.status}`);
    return { user: r.user, org: r.org, role: r.role };
  }
  async function asApp<T>(u: Key, org: string, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U[u].id, org],
      );
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  const activeTrainers = async (cohort = C) =>
    (
      await q(
        "SELECT user_id FROM cohort_trainers WHERE cohort_id = $1 AND status = 'active' ORDER BY user_id",
        [cohort],
      )
    ).rows.map((r) => r.user_id as string);
  const membershipId = async (user: string) =>
    (
      await q("SELECT id FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        A.id,
        user,
      ])
    ).rows[0].id as string;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    actions = await import("@/app/org/[slug]/_training/actions");
    memberActions = await import("@/app/org/[slug]/members/actions");
    trainers = await import("@/server/training/trainers");
    views = await import("@/server/training/views");
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 2 });
    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T76 A',$3), ($4,$5,'T76 B',$6)",
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.otherOwner.id],
    );
    const add = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        org,
        user,
        role,
      ]);
    await add(A.id, U.owner.id, "owner");
    await add(A.id, U.coord.id, "coordinator");
    await add(A.id, U.assessor.id, "assessor");
    await add(A.id, U.assessor2.id, "assessor");
    await add(A.id, U.assessor3.id, "assessor");
    await add(A.id, U.learner.id, "learner");
    await add(B.id, U.otherOwner.id, "owner");
    await add(B.id, U.otherAssessor.id, "assessor");
    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'Forklift'), ($3,$4,'Beta')",
      [P, A.id, PB, B.id],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$3,$4,'Winter','2026-11-01','2027-01-31','active'),
         ($2,$3,$4,'Old','2026-01-01','2026-02-01','active'),
         ($5,$6,$7,'Beta cohort','2026-11-01','2027-01-31','active')`,
      [C, CDONE, A.id, P, CB, B.id, PB],
    );
    await q("UPDATE cohorts SET status = 'completed' WHERE id = $1", [CDONE]);
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t76-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.getDb().$client.end();
  });

  it("the picker offers only this organization's active assessors", async () => {
    const d = await views.getCohortPageData(await actor("coord"), C);
    expect(d.trainerCandidates.map((m) => m.userId).sort()).toEqual(
      [U.assessor.id, U.assessor2.id, U.assessor3.id].sort(),
    );
    expect(d.trainers).toEqual([]);
  });

  it("a coordinator assigns trainers; duplicates and non-assessors are refused", async () => {
    as("coord");
    for (const u of ["assessor", "assessor2", "assessor3"] as const) {
      expect(await actions.assignTrainerAction(A.slug, C, idle, fd({ userId: U[u].id }))).toEqual({
        status: "success",
        message: "Trainer assigned.",
      });
    }
    expect(
      await actions.assignTrainerAction(A.slug, C, idle, fd({ userId: U.assessor.id })),
    ).toMatchObject({
      fieldErrors: { userId: "This person is already a trainer of this cohort." },
    });
    for (const u of ["learner", "coord"] as const) {
      expect(
        await actions.assignTrainerAction(A.slug, C, idle, fd({ userId: U[u].id })),
      ).toMatchObject({
        message: "Only active assessors can be assigned as trainers.",
      });
    }
    expect(
      await actions.assignTrainerAction(A.slug, C, idle, fd({ userId: U.otherAssessor.id })),
    ).toMatchObject({
      message: "Member not found.",
    });
    expect(
      await actions.assignTrainerAction(A.slug, CDONE, idle, fd({ userId: U.assessor.id })),
    ).toMatchObject({
      message: "Trainers can only be assigned to planned or active cohorts.",
    });
    const d = await views.getCohortPageData(await actor("assessor"), C);
    expect(d.trainers).toHaveLength(3);
    expect(d.trainerCandidates).toEqual([]); // not loaded for non-managers
  });

  it("assessors and learners cannot assign or remove trainers", async () => {
    const [t] = await trainers.listCohortTrainers(await actor("coord"), C);
    for (const u of ["assessor", "learner"] as const) {
      as(u);
      expect(
        await actions.assignTrainerAction(A.slug, C, idle, fd({ userId: U.assessor.id })),
      ).toMatchObject({
        message: "You do not have permission to manage cohort trainers.",
      });
      expect(await actions.removeTrainerAction(A.slug, t.id)).toMatchObject({ status: "error" });
    }
    expect(await activeTrainers()).toHaveLength(3);
  });

  it("an assessor sees their own assigned cohorts", async () => {
    const mine = await trainers.listMyTrainerCohorts(await actor("assessor"));
    expect(mine.map((m) => [m.program.name, m.cohort.name])).toEqual([["Forklift", "Winter"]]);
    expect(await trainers.listMyTrainerCohorts(await actor("coord"))).toEqual([]);
  });

  it("another organization cannot see or change the assignments", async () => {
    const [t] = await trainers.listCohortTrainers(await actor("coord"), C);
    as("otherOwner");
    expect(await actions.removeTrainerAction(A.slug, t.id)).toMatchObject({
      message: "Organization not found.",
    });
    expect(await actions.removeTrainerAction(B.slug, t.id)).toMatchObject({
      message: "Trainer assignment not found.",
    });
    expect(
      await actions.assignTrainerAction(B.slug, C, idle, fd({ userId: U.otherAssessor.id })),
    ).toMatchObject({
      message: "Cohort not found.",
    });
    await expect(trainers.listCohortTrainers(await actor("otherOwner", B.slug), C)).rejects.toThrow(
      "Cohort not found.",
    );
  });

  it("removing keeps history; the person can be assigned again", async () => {
    as("coord");
    const t = (await trainers.listCohortTrainers(await actor("coord"), C)).find(
      (x) => x.userId === U.assessor.id,
    )!;
    expect(await actions.removeTrainerAction(A.slug, t.id)).toEqual({
      status: "success",
      message: "Trainer removed.",
    });
    expect(await actions.removeTrainerAction(A.slug, t.id)).toMatchObject({
      message: "Removed trainer assignments cannot be changed.",
    });
    expect(
      await actions.assignTrainerAction(A.slug, C, idle, fd({ userId: U.assessor.id })),
    ).toMatchObject({
      status: "success",
    });
    const rows = (
      await q(
        "SELECT status FROM cohort_trainers WHERE cohort_id = $1 AND user_id = $2 ORDER BY created_at",
        [C, U.assessor.id],
      )
    ).rows;
    expect(rows.map((r) => r.status)).toEqual(["archived", "active"]);
  });

  it("role change away from assessor ends their assignments (audited); removal deletes them", async () => {
    as("owner");
    expect(
      await memberActions.changeRoleAction(
        A.slug,
        await membershipId(U.assessor2.id),
        idle,
        fd({ role: "coordinator" }),
      ),
    ).toMatchObject({
      status: "success",
    });
    expect(await activeTrainers()).not.toContain(U.assessor2.id);
    const audit = (
      await q(
        "SELECT details FROM audit_events WHERE organization_id = $1 AND action = 'trainer.removed' AND details->>'reason' = 'role_changed'",
        [A.id],
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].details.userId).toBe(U.assessor2.id);

    expect(
      await memberActions.removeMemberAction(A.slug, await membershipId(U.assessor3.id)),
    ).toMatchObject({
      status: "success",
    });
    expect(
      (
        await q("SELECT count(*)::int AS n FROM cohort_trainers WHERE user_id = $1", [
          U.assessor3.id,
        ])
      ).rows[0].n,
    ).toBe(0);
    expect(await activeTrainers()).toEqual([U.assessor.id]);
  });

  describe("database protections (raw SQL as the app role)", () => {
    it("RLS: staff see assignments; learners and other organizations see none", async () => {
      expect(
        await asApp(
          "assessor",
          A.id,
          async (db) => (await db.query("SELECT id FROM cohort_trainers")).rowCount,
        ),
      ).toBeGreaterThan(0);
      expect(
        await asApp(
          "learner",
          A.id,
          async (db) => (await db.query("SELECT id FROM cohort_trainers")).rowCount,
        ),
      ).toBe(0);
      expect(
        await asApp(
          "otherOwner",
          A.id,
          async (db) => (await db.query("SELECT id FROM cohort_trainers")).rowCount,
        ),
      ).toBe(0);
    });

    it("assessors cannot insert; nobody deletes or moves an assignment", async () => {
      await asApp("assessor", A.id, async (db) => {
        const e = await attempt(
          db,
          "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id, assigned_by_user_id) VALUES ($1,$2,$3,$3)",
          [A.id, C, U.assessor.id],
        );
        expect(e?.code).toBe("42501");
      });
      await asApp("owner", A.id, async (db) => {
        expect((await attempt(db, "DELETE FROM cohort_trainers"))?.code).toBe("42501");
        expect(
          (await attempt(db, "UPDATE cohort_trainers SET cohort_id = $1", [CDONE]))?.code,
        ).toBe("42501");
        expect(
          (await attempt(db, "UPDATE cohort_trainers SET user_id = $1", [U.coord.id]))?.code,
        ).toBe("42501");
      });
    });

    it("the guard refuses non-assessors even through raw SQL; FKs refuse other organizations", async () => {
      await asApp("owner", A.id, async (db) => {
        const e = await attempt(
          db,
          "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id, assigned_by_user_id) VALUES ($1,$2,$3,$4)",
          [A.id, C, U.learner.id, U.owner.id],
        );
        expect(e?.message).toBe("Only active assessors can be assigned as trainers");
        const cross = await attempt(
          db,
          "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id, assigned_by_user_id) VALUES ($1,$2,$3,$4)",
          [A.id, CB, U.assessor.id, U.owner.id],
        );
        expect(cross?.code).toBe("23503");
      });
      const e = await q(
        "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)",
        [A.id, C, U.otherAssessor.id],
      ).catch((err) => err);
      expect(e.code).toBe("23503"); // B's assessor is not a member of A
    });
  });
});
