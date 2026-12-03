import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 10.2: hour categories (drizzle/0019_hour_categories.sql) - database rules, service, API
 * and Server Actions against the real test database as the restricted app role.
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

describe.skipIf(!hasTestDatabase)("hour categories (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let svc: typeof import("@/server/training/hours");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let views: typeof import("@/server/training/views");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let routes: Record<string, Record<string, Handler>>;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t102-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T102 ${label}` };
  };
  const U = { owner: mk("owner"), coord: mk("coord"), learner: mk("learner"), other: mk("other") };
  type Who = keyof typeof U;
  const A = { id: randomUUID(), slug: `t102-${run}-a` };
  const [P, K] = [randomUUID(), randomUUID()];
  const ENR: Record<string, string> = {};
  const today = new Date().toISOString().slice(0, 10);
  const idle = { status: "idle" as const };

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: A.id } });
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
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
  ) {
    const c = await helpers.sessionCookie(
      helpers.makeSession({
        user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
      }),
    );
    const headers = new Headers({ cookie: `ct_session=${c.ct_session}` });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new NextRequest("http://localhost:3000/api/v1/x", {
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
  const categoryOf = async (id: string) =>
    (await q("SELECT category FROM hour_entries WHERE id = $1", [id])).rows[0].category as string;
  const auditOf = async (id: string, action: string) =>
    (await q("SELECT details FROM audit_events WHERE target_id = $1 AND action = $2", [id, action]))
      .rows;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/hours");
    actions = await import("@/app/org/[slug]/_training/actions");
    views = await import("@/server/training/views");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    routes = {
      myHours: await import("@/app/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/hours/route"),
      myEntry: await import("@/app/api/v1/orgs/[slug]/my/hours/[entryId]/route"),
      approve: await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/approve/route"),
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
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T102',$3)",
      [A.id, A.slug, U.owner.id],
    );
    for (const [u, role] of [
      ["owner", "owner"],
      ["coord", "coordinator"],
      ["learner", "learner"],
      ["other", "learner"],
    ] as const) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        A.id,
        U[u].id,
        role,
      ]);
    }
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'P')", [P, A.id]);
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'K', current_date - 30, current_date + 30, 'active')`,
      [K, A.id, P],
    );
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const u of ["learner", "other"] as const) {
      ENR[u] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, K, U[u].id],
        )
      ).rows[0].id;
    }
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = $1", [A.id]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t102-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  const log = (category?: string) =>
    svc.logHours(actor("learner"), ENR.learner, {
      activityDate: today,
      minutes: 30,
      description: "Ward round",
      ...(category ? { category: category as "practical" } : {}),
    });

  // ------------------------------------------------------------------------- database
  describe("database", () => {
    it("the column: NOT NULL, default 'other', exactly the five categories", async () => {
      const { rows } = await q(
        `SELECT is_nullable, column_default, udt_name FROM information_schema.columns
          WHERE table_name = 'hour_entries' AND column_name = 'category'`,
      );
      expect(rows[0]).toEqual({
        is_nullable: "NO",
        column_default: "'other'::hour_category",
        udt_name: "hour_category",
      });
      const values = await q("SELECT unnest(enum_range(NULL::hour_category))::text AS v");
      expect(values.rows.map((r) => r.v)).toEqual([
        "classroom",
        "practical",
        "online",
        "supervised_placement",
        "other",
      ]);
      // Nothing anywhere is left without a category (existing rows became 'other').
      expect(
        (await q("SELECT count(*)::int AS n FROM hour_entries WHERE category IS NULL")).rows[0].n,
      ).toBe(0);
    });

    it("a learner logs with a category; without one it is 'other'; unknown values are refused", async () => {
      await asApp("learner", async (db) => {
        const insert = (cat: string | null) =>
          attempt(
            db,
            cat === null
              ? "INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date, minutes, description) VALUES ($1,$2,$3,current_date,10,'x')"
              : "INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date, minutes, description, category) VALUES ($1,$2,$3,current_date,10,'x',$4)",
            cat === null
              ? [A.id, ENR.learner, U.learner.id]
              : [A.id, ENR.learner, U.learner.id, cat],
          );
        expect(await insert("online")).toBeNull();
        expect(await insert(null)).toBeNull();
        expect((await insert("lunch"))?.code).toBe("22P02");
        const { rows } = await db.query(
          "SELECT category FROM hour_entries WHERE enrollment_id = $1 ORDER BY created_at, category",
          [ENR.learner],
        );
        expect(rows.map((r) => r.category).sort()).toEqual(["online", "other"]);
      });
    });

    it("only the learner changes it, only through hours_edit, only while submitted", async () => {
      const entry = await log("classroom");
      const editSql =
        "SELECT app.hours_edit($1, $2, NULL::date, NULL::integer, NULL::text, $3::public.hour_category) AS id";
      await asApp("learner", async (db) => {
        expect((await db.query(editSql, [A.id, entry.id, "practical"])).rows[0].id).toBe(entry.id);
        expect(
          (await db.query("SELECT category FROM hour_entries WHERE id = $1", [entry.id])).rows[0]
            .category,
        ).toBe("practical");
        // The app role has no UPDATE privilege at all.
        expect(
          (
            await attempt(db, "UPDATE hour_entries SET category = 'online' WHERE id = $1", [
              entry.id,
            ])
          )?.code,
        ).toBe("42501");
      });
      // Staff and other learners cannot use the learner function on it.
      for (const u of ["coord", "other"] as const) {
        await asApp(u, async (db) => {
          expect((await db.query(editSql, [A.id, entry.id, "online"])).rows[0].id).toBeNull();
        });
      }
    });

    it("frozen once reviewed or withdrawn; reviewing/withdrawing can never change it (guard)", async () => {
      const reviewed = await log("online");
      await svc.reviewHours(actor("coord"), reviewed.id, "approved", null);
      await asApp("learner", async (db) => {
        const e = await attempt(
          db,
          "SELECT app.hours_edit($1, $2, NULL::date, NULL::integer, NULL::text, 'classroom'::public.hour_category)",
          [A.id, reviewed.id],
        );
        expect(e?.message).toBe("Only submitted hour entries can be changed");
      });
      // Even a trusted direct UPDATE: the guard refuses changing it while withdrawing/reviewing.
      const open = await log("online");
      await q("BEGIN");
      try {
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U.learner.id,
          A.id,
        ]);
        const withdraw = await admin
          .query(
            "UPDATE hour_entries SET status = 'withdrawn', category = 'classroom' WHERE id = $1",
            [open.id],
          )
          .catch((err: { message: string }) => err);
        expect(withdraw).toMatchObject({
          message: "Hour entry details cannot be changed when withdrawing or reviewing",
        });
      } finally {
        await q("ROLLBACK");
      }
      await q("BEGIN");
      try {
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U.coord.id,
          A.id,
        ]);
        const review = await admin
          .query(
            "UPDATE hour_entries SET status = 'approved', category = 'classroom' WHERE id = $1",
            [open.id],
          )
          .catch((err: { message: string }) => err);
        expect(review).toMatchObject({
          message: "Hour entry details cannot be changed when withdrawing or reviewing",
        });
      } finally {
        await q("ROLLBACK");
      }
      expect(await categoryOf(open.id)).toBe("online");
    });
  });

  // -------------------------------------------------------------------------- service
  describe("service", () => {
    it("logHours: default 'other', or the chosen category; audited", async () => {
      const plain = await log();
      expect(plain.category).toBe("other");
      const chosen = await log("supervised_placement");
      expect(chosen.category).toBe("supervised_placement");
      expect((await auditOf(chosen.id, "hours.submitted"))[0].details).toMatchObject({
        category: "supervised_placement",
      });
    });

    it("editMyHours changes only the category (audited as a changed field); schemas reject unknown values", async () => {
      const e = await log("classroom");
      const edited = await svc.editMyHours(actor("learner"), e.id, { category: "practical" });
      expect(edited).toMatchObject({
        category: "practical",
        minutes: 30,
        description: "Ward round",
      });
      expect((await auditOf(e.id, "hours.updated"))[0].details).toMatchObject({
        category: "practical",
        fields: ["category"],
      });
      expect(
        svc.logHoursSchema.safeParse({
          activityDate: today,
          minutes: 5,
          description: "x",
          category: "nap",
        }).success,
      ).toBe(false);
      expect(svc.editHoursSchema.safeParse({ category: "nap" }).success).toBe(false);
      expect(svc.editHoursSchema.safeParse({ category: "online" }).success).toBe(true);
    });

    it("the review queue shows each entry's category", async () => {
      const e = await log("online");
      const access = {
        user: { id: U.coord.id, sub: U.coord.sub, email: U.coord.email, name: U.coord.name },
        org: { id: A.id, slug: A.slug, name: "T102" },
        role: "coordinator" as const,
      };
      const d = await views.getHoursReviewData(access, K);
      expect(d.queue.find((h) => h.id === e.id)?.category).toBe("online");
    });
  });

  // ------------------------------------------------------------------------------ API
  describe("API", () => {
    it("log with a category (201), default other, bad value 400; PATCH it; 422 once reviewed", async () => {
      const created = await api(
        "myHours",
        "POST",
        "learner",
        { enrollmentId: ENR.learner },
        {
          activityDate: today,
          minutes: 45,
          description: "Simulation lab",
          category: "practical",
        },
      );
      expect(created.status).toBe(201);
      expect(created.body.data.category).toBe("practical");
      const plain = await api(
        "myHours",
        "POST",
        "learner",
        { enrollmentId: ENR.learner },
        {
          activityDate: today,
          minutes: 15,
          description: "Reading",
        },
      );
      expect(plain.body.data.category).toBe("other");
      const bad = await api(
        "myHours",
        "POST",
        "learner",
        { enrollmentId: ENR.learner },
        {
          activityDate: today,
          minutes: 15,
          description: "x",
          category: "lunch",
        },
      );
      expect(bad.status).toBe(400);
      expect(bad.body.error.fieldErrors.category).toBe("Choose a valid category.");

      const id = created.body.data.id;
      const patched = await api(
        "myEntry",
        "PATCH",
        "learner",
        { entryId: id },
        { category: "online" },
      );
      expect(patched.status).toBe(200);
      expect(patched.body.data.category).toBe("online");
      expect((await api("approve", "POST", "coord", { entryId: id }, {})).status).toBe(200);
      const late = await api(
        "myEntry",
        "PATCH",
        "learner",
        { entryId: id },
        { category: "classroom" },
      );
      expect(late.status).toBe(422);
      expect(await categoryOf(id)).toBe("online");
    });
  });

  // ------------------------------------------------------------------- Server Actions
  describe("Server Actions", () => {
    it("log and edit with the category field from the form", async () => {
      as("learner");
      const fd = new FormData();
      fd.set("activityDate", today);
      fd.set("minutes", "20");
      fd.set("description", "Placement shift (action)");
      fd.set("category", "supervised_placement");
      expect(await actions.logHoursAction(A.slug, ENR.learner, idle, fd)).toMatchObject({
        status: "success",
      });
      const { rows } = await q(
        "SELECT id, category FROM hour_entries WHERE description = 'Placement shift (action)' AND enrollment_id = $1",
        [ENR.learner],
      );
      expect(rows[0].category).toBe("supervised_placement");

      const edit = new FormData();
      edit.set("category", "classroom");
      expect(await actions.editHoursAction(A.slug, rows[0].id, idle, edit)).toMatchObject({
        status: "success",
      });
      expect(await categoryOf(rows[0].id)).toBe("classroom");

      const bad = new FormData();
      bad.set("category", "nap");
      expect(await actions.editHoursAction(A.slug, rows[0].id, idle, bad)).toMatchObject({
        status: "error",
        fieldErrors: { category: "Choose a valid category." },
      });
    });
  });
});
