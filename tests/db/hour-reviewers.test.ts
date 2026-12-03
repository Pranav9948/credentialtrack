import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 10.4: assigning a reviewer (drizzle/0021_hour_reviewers.sql) - database rules, trusted
 * functions, effective reviewer, "Assigned to me", API and Server Actions. Real test database,
 * restricted app role.
 */
let currentSession: Session | null = null;
vi.mock("@/server/authz/org-access", async (orig) => {
  const actual = await orig<typeof import("@/server/authz/org-access")>();
  return {
    ...actual,
    checkOrgPermission: vi.fn(
      (slug: string, permission: Parameters<typeof actual.evaluateOrgAccess>[2]) =>
        actual.evaluateOrgAccess(currentSession, slug, permission),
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

describe.skipIf(!hasTestDatabase)("hour reviewers (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let svc: typeof import("@/server/training/hours");
  let views: typeof import("@/server/training/views");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let routes: Record<string, Record<string, Handler>>;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t104-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T104 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    trainerA: mk("trainera"), // assessor, trainer of K1
    trainerB: mk("trainerb"), // assessor, trainer of K1
    trainerC: mk("trainerc"), // assessor, trainer of K2
    unassigned: mk("unassigned"), // assessor, no assignment
    l1: mk("l1"), // learner in K1
    l2: mk("l2"), // learner in K2
    lw: mk("lw"), // learner in K1, withdrawn
  };
  type Who = keyof typeof U;
  const A = { id: randomUUID(), slug: `t104-${run}-a` };
  const [P, K1, K2] = [randomUUID(), randomUUID(), randomUUID()];
  const ENR: Record<string, string> = {};
  const today = new Date().toISOString().slice(0, 10);
  const idle = { status: "idle" as const };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: A.id } });
  const access = (u: Who, role: "owner" | "admin" | "coordinator" | "assessor") => ({
    user: { id: U[u].id, sub: U[u].sub, email: U[u].email, name: U[u].name },
    org: { id: A.id, slug: A.slug, name: "T104" },
    role,
  });
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  const assignSql = "SELECT app.hours_assign_reviewer($1, $2, $3::uuid) AS id";
  const NOT_TRAINER = "The reviewer must be an active trainer of this cohort";

  async function asApp<T>(u: Who, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U[u].id, A.id],
      );
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  async function api(
    route: string,
    method: string,
    u: Who,
    params: Record<string, string>,
    body?: unknown,
    query = "",
  ) {
    const c = await helpers.sessionCookie(
      helpers.makeSession({
        user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
      }),
    );
    const headers = new Headers({ cookie: `ct_session=${c.ct_session}` });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new NextRequest(`http://localhost:3000/api/v1/x${query}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await routes[route][method](req, {
      params: Promise.resolve({ slug: A.slug, ...params }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  }
  const log = (learner: "l1" | "l2", reviewer?: Who) =>
    svc.logHours(actor(learner), ENR[learner], {
      activityDate: today,
      minutes: 30,
      description: "Shift",
      ...(reviewer ? { reviewerUserId: U[reviewer].id } : {}),
    });
  const storedReviewer = async (id: string) =>
    (await q("SELECT assigned_reviewer_user_id AS r FROM hour_entries WHERE id = $1", [id])).rows[0]
      .r as string | null;
  const assignAudits = async (id: string) =>
    (
      await q(
        "SELECT actor_user_id, details FROM audit_events WHERE target_id = $1 AND action = 'hours.reviewer_assigned' ORDER BY created_at",
        [id],
      )
    ).rows;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/hours");
    views = await import("@/server/training/views");
    actions = await import("@/app/org/[slug]/_training/actions");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    routes = {
      reviewer: await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/reviewer/route"),
      options:
        await import("@/app/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/reviewers/route"),
      cohortHours: await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/hours/route"),
      myHours: await import("@/app/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/hours/route"),
    } as unknown as Record<string, Record<string, Handler>>;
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
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T104',$3)",
      [A.id, A.slug, U.owner.id],
    );
    for (const [u, role] of [
      ["owner", "owner"],
      ["admin", "admin"],
      ["coord", "coordinator"],
      ["trainerA", "assessor"],
      ["trainerB", "assessor"],
      ["trainerC", "assessor"],
      ["unassigned", "assessor"],
      ["l1", "learner"],
      ["l2", "learner"],
      ["lw", "learner"],
    ] as const) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        A.id,
        U[u].id,
        role,
      ]);
    }
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'P')", [P, A.id]);
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$3,$4,'K1', current_date - 30, current_date + 30, 'active'),
         ($2,$3,$4,'K2', current_date - 30, current_date + 30, 'active')`,
      [K1, K2, A.id, P],
    );
    for (const [k, u] of [
      [K1, "trainerA"],
      [K1, "trainerB"],
      [K2, "trainerC"],
    ] as const) {
      await q(
        "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)",
        [A.id, k, U[u].id],
      );
    }
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const [l, k] of [
      ["l1", K1],
      ["l2", K2],
      ["lw", K1],
    ] as const) {
      ENR[l] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, k, U[l].id],
        )
      ).rows[0].id;
    }
    await q("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [ENR.lw]);
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = $1", [A.id]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t104-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ---------------------------------------------------------------- learner selection
  describe("learner selection", () => {
    it("choices: the active trainers of the learner's OWN loggable enrollment only", async () => {
      const names = async (u: Who, enr: string) =>
        (await svc.listReviewerOptions(actor(u), enr)).map((o) => o.userId).sort();
      expect(await names("l1", ENR.l1)).toEqual([U.trainerA.id, U.trainerB.id].sort());
      expect(await names("l2", ENR.l2)).toEqual([U.trainerC.id]);
      expect(await names("l2", ENR.l1)).toEqual([]); // someone else's enrollment
      expect(await names("lw", ENR.lw)).toEqual([]); // withdrawn: cannot log
      expect(await names("coord", ENR.l1)).toEqual([U.trainerA.id, U.trainerB.id].sort()); // staff may ask
    });

    it("logs with an active trainer of the cohort; no reviewer is fine", async () => {
      expect((await log("l1", "trainerA")).assignedReviewerUserId).toBe(U.trainerA.id);
      expect((await log("l1")).assignedReviewerUserId).toBeNull();
    });

    it("refused: a trainer of another cohort, an unassigned assessor, a coordinator, any other user", async () => {
      for (const who of ["trainerC", "unassigned", "coord", "l2"] as const) {
        await expect(log("l1", who)).rejects.toMatchObject({
          cause: expect.objectContaining({ message: NOT_TRAINER }),
        });
      }
      await asApp("l1", async (db) => {
        const e = await attempt(
          db,
          "INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date, minutes, description, assigned_reviewer_user_id) VALUES ($1,$2,$3,current_date,10,'x',$4)",
          [A.id, ENR.l1, U.l1.id, randomUUID()],
        );
        expect(e).toMatchObject({ code: "23514", message: NOT_TRAINER });
      });
    });

    it("the learner cannot change the reviewer afterwards (no privilege; the guard refuses)", async () => {
      const e = await log("l1", "trainerA");
      await asApp("l1", async (db) => {
        expect(
          (
            await attempt(
              db,
              "UPDATE hour_entries SET assigned_reviewer_user_id = $2 WHERE id = $1",
              [e.id, U.trainerB.id],
            )
          )?.code,
        ).toBe("42501");
        expect(await attempt(db, assignSql, [A.id, e.id, U.trainerB.id])).toBeNull();
        expect((await db.query(assignSql, [A.id, e.id, U.trainerB.id])).rows[0].id).toBeNull();
      });
      await q("BEGIN");
      try {
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U.l1.id,
          A.id,
        ]);
        const g = await admin
          .query("UPDATE hour_entries SET assigned_reviewer_user_id = $2 WHERE id = $1", [
            e.id,
            U.trainerB.id,
          ])
          .catch((x: { message: string }) => x);
        expect(g).toMatchObject({
          message: "Only coordinators, admins and owners can assign reviewers",
        });
      } finally {
        await q("ROLLBACK");
      }
      expect(await storedReviewer(e.id)).toBe(U.trainerA.id);
    });
  });

  // ------------------------------------------------------------------ reassignment
  describe("reassignment", () => {
    it.each<Who>(["coord", "admin", "owner"])(
      "%s reassigns and clears; audited with old and new reviewer",
      async (who) => {
        const e = await log("l1", "trainerA");
        const moved = await svc.assignReviewer(actor(who), e.id, U.trainerB.id);
        expect(moved.reviewer).toEqual({ id: U.trainerB.id, name: U.trainerB.name });
        const cleared = await svc.assignReviewer(actor(who), e.id, null);
        expect(cleared.reviewer).toBeNull();
        expect(await assignAudits(e.id)).toEqual([
          {
            actor_user_id: U[who].id,
            details: {
              entryId: e.id,
              enrollmentId: ENR.l1,
              learnerUserId: U.l1.id,
              reviewerUserId: U.trainerB.id,
              previousReviewerUserId: U.trainerA.id,
            },
          },
          {
            actor_user_id: U[who].id,
            details: {
              entryId: e.id,
              enrollmentId: ENR.l1,
              learnerUserId: U.l1.id,
              reviewerUserId: null,
              previousReviewerUserId: U.trainerB.id,
            },
          },
        ]);
        expect(JSON.stringify(await assignAudits(e.id))).not.toContain("Shift"); // never the description
      },
    );

    it("assigning the same reviewer again changes nothing and is not audited", async () => {
      const e = await log("l1", "trainerA");
      await svc.assignReviewer(actor("coord"), e.id, U.trainerA.id);
      expect(await assignAudits(e.id)).toEqual([]);
    });

    it("refused: assessors (even trainers) and learners; not a trainer of the cohort; reviewed entries", async () => {
      const e = await log("l1", "trainerA");
      for (const who of ["trainerA", "trainerB", "unassigned", "l1", "l2"] as const) {
        await asApp(who, async (db) => {
          expect((await db.query(assignSql, [A.id, e.id, U.trainerB.id])).rows[0].id).toBeNull();
        });
      }
      await asApp("coord", async (db) => {
        for (const bad of [U.trainerC.id, U.unassigned.id, U.l2.id, U.l1.id]) {
          expect(await attempt(db, assignSql, [A.id, e.id, bad])).toMatchObject({
            code: "23514",
            message: NOT_TRAINER,
          });
        }
      });
      await svc.reviewHours(actor("coord"), e.id, "approved", null);
      await asApp("coord", async (db) => {
        expect(await attempt(db, assignSql, [A.id, e.id, U.trainerB.id])).toMatchObject({
          message: "Only submitted hour entries can be changed",
        });
      });
      expect(await storedReviewer(e.id)).toBe(U.trainerA.id);
      expect(await assignAudits(e.id)).toEqual([]);
    });

    it("the guard: nothing else may change together with the reviewer", async () => {
      const e = await log("l1", "trainerA");
      await q("BEGIN");
      try {
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U.coord.id,
          A.id,
        ]);
        const g = await admin
          .query(
            "UPDATE hour_entries SET assigned_reviewer_user_id = $2, minutes = 600 WHERE id = $1",
            [e.id, U.trainerB.id],
          )
          .catch((x: { message: string }) => x);
        expect(g).toMatchObject({ message: "The reviewer can only be changed on its own" });
      } finally {
        await q("ROLLBACK");
      }
    });
  });

  // -------------------------------------------------- ended assignments, queue, approval
  describe("effective reviewer, Assigned to me, approval", () => {
    it("ended trainer assignment: shown as Unassigned, out of 'Assigned to me', not assignable", async () => {
      const e = await log("l1", "trainerB");
      const mine = async (u: Who) =>
        (await svc.listCohortHours(actor(u), K1, "submitted", { assignedToMe: true })).map(
          (h) => h.id,
        );
      expect(await mine("trainerB")).toContain(e.id);
      expect(await mine("trainerA")).not.toContain(e.id);

      await q(
        "UPDATE cohort_trainers SET status = 'archived' WHERE organization_id = $1 AND cohort_id = $2 AND user_id = $3 AND status = 'active'",
        [A.id, K1, U.trainerB.id],
      );
      try {
        const row = (await svc.listCohortHours(actor("coord"), K1)).find((h) => h.id === e.id)!;
        expect(row.reviewer).toBeNull(); // "Unassigned"
        expect(row.assignedReviewerUserId).toBe(U.trainerB.id); // kept as history
        expect(await mine("trainerB")).not.toContain(e.id);
        await expect(svc.assignReviewer(actor("coord"), e.id, U.trainerB.id)).rejects.toMatchObject(
          {
            cause: expect.objectContaining({ message: NOT_TRAINER }),
          },
        );
      } finally {
        await q(
          "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)",
          [A.id, K1, U.trainerB.id],
        );
      }
    });

    it("the review page data: 'Assigned to me' filters the queue; totals stay for the whole cohort", async () => {
      const mineEntry = await log("l1", "trainerA");
      const other = await log("l1", "trainerB");
      const all = await views.getHoursReviewData(access("trainerA", "assessor"), K1);
      const filtered = await views.getHoursReviewData(access("trainerA", "assessor"), K1, {
        assigned: "me",
      });
      expect(filtered.assignedToMe).toBe(true);
      expect(filtered.queue.map((h) => h.id)).toContain(mineEntry.id);
      expect(filtered.queue.map((h) => h.id)).not.toContain(other.id);
      expect(filtered.queue.every((h) => h.reviewer?.id === U.trainerA.id)).toBe(true);
      expect(filtered.cohortTotals).toEqual(all.cohortTotals);
    });

    it("assignment does not limit approval: other eligible reviewers can still approve; rules unchanged", async () => {
      const a = await log("l1", "trainerA");
      expect((await svc.reviewHours(actor("trainerB"), a.id, "approved", null)).status).toBe(
        "approved",
      ); // other trainer
      const b = await log("l1", "trainerA");
      expect((await svc.reviewHours(actor("coord"), b.id, "rejected", "Duplicate")).status).toBe(
        "rejected",
      );
      const c = await log("l1", "trainerA");
      await expect(svc.reviewHours(actor("unassigned"), c.id, "approved", null)).rejects.toThrow(
        "You can only review hours for cohorts where you are an assigned trainer.",
      );
      await expect(svc.reviewHours(actor("trainerC"), c.id, "approved", null)).rejects.toThrow(
        "You can only review hours for cohorts where you are an assigned trainer.",
      );
    });
  });

  // ---------------------------------------------------------------- API and actions
  describe("API and Server Actions", () => {
    it("POST .../reviewer: coordinator 200; assessor and learner 403; not a trainer 422", async () => {
      const e = await log("l1");
      const ok = await api(
        "reviewer",
        "POST",
        "coord",
        { entryId: e.id },
        { reviewerUserId: U.trainerA.id },
      );
      expect(ok.status).toBe(200);
      expect(ok.body.data.reviewer).toEqual({ id: U.trainerA.id, name: U.trainerA.name });
      expect(
        (
          await api(
            "reviewer",
            "POST",
            "trainerA",
            { entryId: e.id },
            { reviewerUserId: U.trainerB.id },
          )
        ).status,
      ).toBe(403);
      expect(
        (await api("reviewer", "POST", "l1", { entryId: e.id }, { reviewerUserId: U.trainerB.id }))
          .status,
      ).toBe(403);
      const bad = await api(
        "reviewer",
        "POST",
        "coord",
        { entryId: e.id },
        { reviewerUserId: U.trainerC.id },
      );
      expect(bad.status).toBe(422);
      expect(bad.body.error.message).toBe("The reviewer must be an active trainer of this cohort.");
      expect(
        (await api("reviewer", "POST", "coord", { entryId: e.id }, { reviewerUserId: null })).body
          .data.reviewer,
      ).toBeNull();
    });

    it("GET .../reviewers (learner) and logging with reviewerUserId through the API", async () => {
      const opts = await api("options", "GET", "l1", { enrollmentId: ENR.l1 });
      expect(opts.status).toBe(200);
      expect(opts.body.data.map((o: { userId: string }) => o.userId).sort()).toEqual(
        [U.trainerA.id, U.trainerB.id].sort(),
      );
      expect((await api("options", "GET", "coord", { enrollmentId: ENR.l1 })).status).toBe(403); // learners' route
      const created = await api(
        "myHours",
        "POST",
        "l1",
        { enrollmentId: ENR.l1 },
        {
          activityDate: today,
          minutes: 15,
          description: "API",
          reviewerUserId: U.trainerB.id,
        },
      );
      expect(created.status).toBe(201);
      expect(created.body.data.assignedReviewerUserId).toBe(U.trainerB.id);
      const refused = await api(
        "myHours",
        "POST",
        "l1",
        { enrollmentId: ENR.l1 },
        {
          activityDate: today,
          minutes: 15,
          description: "API",
          reviewerUserId: U.trainerC.id,
        },
      );
      expect(refused.status).toBe(422);
    });

    it("GET cohort hours ?assigned=me", async () => {
      const e = await log("l1", "trainerB");
      const res = await api(
        "cohortHours",
        "GET",
        "trainerB",
        { cohortId: K1 },
        undefined,
        "?assigned=me",
      );
      expect(res.status).toBe(200);
      expect(res.body.data.map((h: { id: string }) => h.id)).toContain(e.id);
      expect(
        res.body.data.every(
          (h: { reviewer: { id: string } | null }) => h.reviewer?.id === U.trainerB.id,
        ),
      ).toBe(true);
      expect(
        (await api("cohortHours", "GET", "trainerB", { cohortId: K1 }, undefined, "?assigned=you"))
          .status,
      ).toBe(400);
    });

    it("Server Actions: learner logs with a reviewer; coordinator reassigns; assessor refused", async () => {
      as("l1");
      const fd = new FormData();
      fd.set("activityDate", today);
      fd.set("minutes", "25");
      fd.set("description", "Action reviewer");
      fd.set("reviewerUserId", U.trainerA.id);
      expect(await actions.logHoursAction(A.slug, ENR.l1, idle, fd)).toMatchObject({
        status: "success",
      });
      const id = (
        await q(
          "SELECT id FROM hour_entries WHERE description = 'Action reviewer' AND enrollment_id = $1",
          [ENR.l1],
        )
      ).rows[0].id;
      expect(await storedReviewer(id)).toBe(U.trainerA.id);

      const pick = new FormData();
      pick.set("reviewerUserId", U.trainerB.id);
      as("coord");
      expect(await actions.assignReviewerAction(A.slug, id, idle, pick)).toEqual({
        status: "success",
        message: `Assigned to ${U.trainerB.name}.`,
      });
      as("trainerA");
      expect(await actions.assignReviewerAction(A.slug, id, idle, pick)).toMatchObject({
        status: "error",
        message: "Only coordinators, admins and owners can assign reviewers.",
      });
      as("coord");
      expect(await actions.assignReviewerAction(A.slug, id, idle, new FormData())).toEqual({
        status: "success",
        message: "Reviewer cleared.",
      });
    });
  });
});
