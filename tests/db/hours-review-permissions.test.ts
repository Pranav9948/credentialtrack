import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canReviewHours } from "@/app/org/[slug]/_training/hours-format";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 10.3: who may approve or reject hours (drizzle/0020_hours_review_trainers.sql), enforced
 * by the database: owner/admin/coordinator any entry; assessors only in cohorts where they are an
 * ACTIVE trainer; nobody their own. Real test database, restricted app role.
 */
describe("canReviewHours (UI helper - buttons only)", () => {
  it.each([
    ["owner", false, true],
    ["admin", false, true],
    ["coordinator", false, true],
    ["assessor", true, true],
    ["assessor", false, false],
    ["learner", true, false],
  ] as const)("%s (trainer: %s) -> %s", (role, trainer, expected) => {
    expect(canReviewHours(role, trainer)).toBe(expected);
  });
});

describe.skipIf(!hasTestDatabase)("hours review permissions (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let svc: typeof import("@/server/training/hours");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let approveRoute: Record<string, Handler>;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t103-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T103 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    trainer: mk("trainer"), // assessor, active trainer of K1
    unassigned: mk("unassigned"), // assessor, no assignment
    otherTrainer: mk("othertrainer"), // assessor, trainer of K2 only
    l1: mk("l1"), // learner in K1
    l2: mk("l2"), // learner in K2
    bOwner: mk("bowner"),
  };
  type Who = keyof typeof U;
  const A = { id: randomUUID(), slug: `t103-${run}-a` };
  const B = { id: randomUUID(), slug: `t103-${run}-b` };
  const [P, K1, K2] = [randomUUID(), randomUUID(), randomUUID()];
  const ENR: Record<string, string> = {};
  const today = new Date().toISOString().slice(0, 10);
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who, org = A) => ({ user: { id: U[u].id }, org: { id: org.id } });
  const reviewSql = "SELECT app.hours_review($1, $2, $3::public.hour_entry_status, $4::text) AS id";
  const TRAINER_ONLY = "You can only review hours for cohorts where you are an assigned trainer";

  async function asApp<T>(u: Who, fn: (db: pg.PoolClient) => Promise<T>, org = A) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U[u].id, org.id],
      );
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  const entry = async (learner: "l1" | "l2") =>
    (
      await svc.logHours(actor(learner), ENR[learner], {
        activityDate: today,
        minutes: 30,
        description: "Shift",
      })
    ).id;
  const statusOf = async (id: string) =>
    (await q("SELECT status FROM hour_entries WHERE id = $1", [id])).rows[0].status as string;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/hours");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    approveRoute =
      (await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/approve/route")) as unknown as Record<
        string,
        Handler
      >;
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
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T103 A',$3), ($4,$5,'T103 B',$6)",
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.bOwner.id],
    );
    for (const [u, role] of [
      ["owner", "owner"],
      ["admin", "admin"],
      ["coord", "coordinator"],
      ["trainer", "assessor"],
      ["unassigned", "assessor"],
      ["otherTrainer", "assessor"],
      ["l1", "learner"],
      ["l2", "learner"],
    ] as const) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        A.id,
        U[u].id,
        role,
      ]);
    }
    await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')", [
      B.id,
      U.bOwner.id,
    ]);
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'P')", [P, A.id]);
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$3,$4,'K1', current_date - 30, current_date + 30, 'active'),
         ($2,$3,$4,'K2', current_date - 30, current_date + 30, 'active')`,
      [K1, K2, A.id, P],
    );
    await q(
      "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3), ($1,$4,$5)",
      [A.id, K1, U.trainer.id, K2, U.otherTrainer.id],
    );
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const [l, k] of [
      ["l1", K1],
      ["l2", K2],
    ] as const) {
      ENR[l] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, k, U[l].id],
        )
      ).rows[0].id;
    }
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t103-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  it("app.can_review_hours: managers always; assessors only as active trainers of THAT cohort", async () => {
    const can = (u: Who, enrollment: string, org = A) =>
      asApp(
        u,
        async (db) =>
          (await db.query("SELECT app.can_review_hours($1, $2) AS ok", [org.id, enrollment]))
            .rows[0].ok,
        org,
      );
    for (const u of ["owner", "admin", "coord"] as const) {
      expect(await can(u, ENR.l1)).toBe(true);
      expect(await can(u, ENR.l2)).toBe(true);
    }
    expect(await can("trainer", ENR.l1)).toBe(true);
    expect(await can("trainer", ENR.l2)).toBe(false);
    expect(await can("otherTrainer", ENR.l1)).toBe(false);
    expect(await can("otherTrainer", ENR.l2)).toBe(true);
    expect(await can("unassigned", ENR.l1)).toBe(false);
    expect(await can("l2", ENR.l1)).toBe(false);
    expect(await can("bOwner", ENR.l1, B)).toBe(false); // other organization's context
  });

  it("the database refuses unassigned assessors and trainers of other cohorts (no review recorded)", async () => {
    const id = await entry("l1");
    for (const u of ["unassigned", "otherTrainer"] as const) {
      await asApp(u, async (db) => {
        for (const decision of ["approved", "rejected"]) {
          const e = await attempt(db, reviewSql, [A.id, id, decision, "note"]);
          expect(e).toMatchObject({ code: "42501", message: TRAINER_ONLY });
        }
      });
    }
    expect(await statusOf(id)).toBe("submitted");
    expect(
      (
        await q(
          "SELECT count(*)::int AS n FROM audit_events WHERE target_id = $1 AND action LIKE 'hours.%ed' AND action <> 'hours.submitted'",
          [id],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it("the cohort's trainer, coordinators, admins and owners can review", async () => {
    for (const u of ["trainer", "coord", "admin", "owner"] as const) {
      const id = await entry("l1");
      await asApp(u, async (db) => {
        expect((await db.query(reviewSql, [A.id, id, "approved", null])).rows[0].id).toBe(id);
      });
    }
    // otherTrainer reviews in ITS cohort.
    const k2 = await entry("l2");
    await asApp("otherTrainer", async (db) => {
      expect(
        (await db.query(reviewSql, [A.id, k2, "rejected", "Wrong cohort date"])).rows[0].id,
      ).toBe(k2);
    });
  });

  it("an ended assignment stops the access at once; a new one restores it", async () => {
    const id = await entry("l1");
    await q(
      "UPDATE cohort_trainers SET status = 'archived' WHERE organization_id = $1 AND cohort_id = $2 AND user_id = $3 AND status = 'active'",
      [A.id, K1, U.trainer.id],
    );
    try {
      await asApp("trainer", async (db) => {
        expect(await attempt(db, reviewSql, [A.id, id, "approved", null])).toMatchObject({
          message: TRAINER_ONLY,
        });
      });
    } finally {
      await q(
        "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)",
        [A.id, K1, U.trainer.id],
      );
    }
    await asApp("trainer", async (db) => {
      expect((await db.query(reviewSql, [A.id, id, "approved", null])).rows[0].id).toBe(id);
    });
  });

  it("the guard enforces it too (no direct UPDATE can bypass it)", async () => {
    const id = await entry("l1");
    await q("BEGIN");
    try {
      await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
        U.unassigned.id,
        A.id,
      ]);
      const e = await admin
        .query("UPDATE hour_entries SET status = 'approved' WHERE id = $1", [id])
        .catch((err: { message: string; code: string }) => err);
      expect(e).toMatchObject({ code: "42501", message: TRAINER_ONLY });
    } finally {
      await q("ROLLBACK");
    }
    expect(await statusOf(id)).toBe("submitted");
  });

  it("service and API: 403 with a clear message for an unassigned assessor; 200 for the trainer", async () => {
    const id = await entry("l1");
    await expect(svc.reviewHours(actor("unassigned"), id, "approved", null)).rejects.toThrow(
      "You can only review hours for cohorts where you are an assigned trainer.",
    );
    const call = async (u: Who) => {
      const c = await helpers.sessionCookie(
        helpers.makeSession({
          user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
        }),
      );
      const req = new NextRequest("http://localhost:3000/api/v1/x", {
        method: "POST",
        headers: { cookie: `ct_session=${c.ct_session}`, "content-type": "application/json" },
        body: "{}",
      });
      const res = await approveRoute.POST(req, {
        params: Promise.resolve({ slug: A.slug, entryId: id }),
      });
      return { status: res.status, body: await res.json() };
    };
    const refused = await call("unassigned");
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(
      "You can only review hours for cohorts where you are an assigned trainer.",
    );
    expect(await statusOf(id)).toBe("submitted");
    expect((await call("trainer")).status).toBe(200);
    expect(await statusOf(id)).toBe("approved");
  });

  it("assessors can still VIEW every cohort's hours (only reviewing is restricted)", async () => {
    await entry("l2");
    const list = await svc.listCohortHours(actor("unassigned"), K2);
    expect(list.length).toBeGreaterThan(0);
  });
});
