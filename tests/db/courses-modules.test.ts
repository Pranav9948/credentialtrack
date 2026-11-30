import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Courses and modules (Stage 7.4) against the real test database as the restricted app role:
 * RLS role matrix, privileges (no DELETE, fixed parent), two-column foreign keys (no cross-org
 * links), guards (archived parents), deferrable unique positions, the services (reorder rules)
 * and the Server Actions with the real permission decision.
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

describe.skipIf(!hasTestDatabase)("courses and modules (real database)", () => {
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let coursesSvc: typeof import("@/server/training/courses");
  let modulesSvc: typeof import("@/server/training/modules");
  let views: typeof import("@/server/training/views");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t74-${run}-${label}`,
    email: `${label}.${run}@t74.example`,
    name: `T74 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    learner: mk("learner"),
    otherOwner: mk("otherowner"),
  };
  type Key = keyof typeof U;
  const A = { id: randomUUID(), slug: `t74-${run}-a` };
  const B = { id: randomUUID(), slug: `t74-${run}-b` };
  const P = randomUUID(); // program in A
  const PB = randomUUID(); // program in B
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
  /** Raw SQL as the app role with an RLS context, rolled back afterwards. */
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

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    actions = await import("@/app/org/[slug]/_training/actions");
    coursesSvc = await import("@/server/training/courses");
    modulesSvc = await import("@/server/training/modules");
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
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T74 A',$3), ($4,$5,'T74 B',$6)",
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
    await add(A.id, U.learner.id, "learner");
    await add(B.id, U.otherOwner.id, "owner");
    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'Forklift'), ($3,$4,'Beta program')",
      [P, A.id, PB, B.id],
    );
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t74-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.getDb().$client.end();
  });

  const courseIds = async () =>
    (await q("SELECT id FROM courses WHERE program_id = $1 ORDER BY position", [P])).rows.map(
      (r) => r.id as string,
    );
  const moduleIds = async (course: string) =>
    (await q("SELECT id FROM modules WHERE course_id = $1 ORDER BY position", [course])).rows.map(
      (r) => r.id as string,
    );

  let c1 = "";
  let c2 = "";
  let c3 = "";

  describe("courses through the Server Actions", () => {
    it("a coordinator adds courses; they get positions 0, 1, 2 in order", async () => {
      as("coord");
      for (const name of ["Theory", "Practical", "Assessment"]) {
        expect(await actions.createCourseAction(A.slug, P, idle, fd({ name }))).toEqual({
          status: "success",
          message: `Course "${name}" created.`,
        });
      }
      [c1, c2, c3] = await courseIds();
      const rows = (
        await q("SELECT name, position FROM courses WHERE program_id = $1 ORDER BY position", [P])
      ).rows;
      expect(rows).toEqual([
        { name: "Theory", position: 0 },
        { name: "Practical", position: 1 },
        { name: "Assessment", position: 2 },
      ]);
      const audit = (
        await q(
          "SELECT count(*)::int AS n FROM audit_events WHERE organization_id = $1 AND action = 'course.created'",
          [A.id],
        )
      ).rows[0].n;
      expect(audit).toBe(3);
    });

    it("duplicate names (any letter case) are a friendly field error", async () => {
      as("coord");
      expect(
        await actions.createCourseAction(A.slug, P, idle, fd({ name: "theory" })),
      ).toMatchObject({
        status: "error",
        fieldErrors: { name: "A course with this name already exists in this program." },
      });
    });

    it("assessors and learners cannot create, edit, archive or move courses", async () => {
      for (const u of ["assessor", "learner"] as const) {
        as(u);
        expect(await actions.createCourseAction(A.slug, P, idle, fd({ name: "X" }))).toMatchObject({
          message: "You do not have permission to manage courses.",
        });
        expect(await actions.updateCourseAction(A.slug, c1, idle, fd({ name: "X" }))).toMatchObject(
          {
            status: "error",
          },
        );
        expect(await actions.setCourseStatusAction(A.slug, c1, "archived")).toMatchObject({
          status: "error",
        });
        expect(await actions.moveCourseAction(A.slug, c1, "down")).toMatchObject({
          status: "error",
        });
      }
      expect(await courseIds()).toEqual([c1, c2, c3]);
    });

    it("edits a course", async () => {
      as("owner");
      expect(
        await actions.updateCourseAction(
          A.slug,
          c1,
          idle,
          fd({ name: "Theory 101", code: "T1", description: "Intro" }),
        ),
      ).toEqual({ status: "success", message: "Course saved." });
      expect(
        (await q("SELECT name, code, description FROM courses WHERE id = $1", [c1])).rows[0],
      ).toEqual({
        name: "Theory 101",
        code: "T1",
        description: "Intro",
      });
    });

    it("moves courses up and down (ends stay put) and audits the reorder", async () => {
      as("coord");
      expect(await actions.moveCourseAction(A.slug, c3, "up")).toEqual({
        status: "success",
        message: "Order saved.",
      });
      expect(await courseIds()).toEqual([c1, c3, c2]);
      await actions.moveCourseAction(A.slug, c1, "up"); // already first: unchanged
      expect(await courseIds()).toEqual([c1, c3, c2]);
      await actions.moveCourseAction(A.slug, c1, "down");
      expect(await courseIds()).toEqual([c3, c1, c2]);
      expect(await actions.moveCourseAction(A.slug, c1, "sideways")).toMatchObject({
        status: "error",
        message: "Invalid direction.",
      });
      const n = (
        await q(
          "SELECT count(*)::int AS n FROM audit_events WHERE organization_id = $1 AND action = 'course.reordered'",
          [A.id],
        )
      ).rows[0].n;
      expect(n).toBe(2);
    });

    it("a full reorder must list every course exactly once", async () => {
      const coord = await actor("coord");
      for (const bad of [
        [c1, c2],
        [c1, c2, c3, c3],
        [c1, c2, randomUUID()],
      ]) {
        await expect(coursesSvc.reorderCourses(coord, P, bad)).rejects.toThrow(
          "The new order must list every course of this program exactly once.",
        );
      }
      await coursesSvc.reorderCourses(coord, P, [c1, c2, c3]);
      expect(await courseIds()).toEqual([c1, c2, c3]);
    });

    it("another organization cannot see, change or reorder the courses", async () => {
      as("otherOwner");
      expect(
        await actions.updateCourseAction(A.slug, c1, idle, fd({ name: "Hacked" })),
      ).toMatchObject({
        message: "Organization not found.",
      });
      expect(
        await actions.updateCourseAction(B.slug, c1, idle, fd({ name: "Hacked" })),
      ).toMatchObject({
        message: "Course not found.",
      });
      expect(await actions.moveCourseAction(B.slug, c1, "down")).toMatchObject({
        message: "Course not found.",
      });
      expect(
        await actions.createCourseAction(B.slug, P, idle, fd({ name: "Sneaky" })),
      ).toMatchObject({
        message: "Program not found.",
      });
      const other = await actor("otherOwner", B.slug);
      await expect(coursesSvc.reorderCourses(other, P, [c1, c2, c3])).rejects.toThrow(
        "Program not found.",
      );
      await expect(views.getCoursePageData(other, c1)).rejects.toThrow("Course not found.");
      await expect(views.getCoursePageData(await actor("coord"), "not-a-uuid")).rejects.toThrow(
        "Course not found.",
      );
      expect((await q("SELECT name FROM courses WHERE id = $1", [c1])).rows[0].name).toBe(
        "Theory 101",
      );
    });
  });

  describe("modules", () => {
    let m1 = "";
    let m2 = "";

    it("adds, edits and moves modules within a course", async () => {
      as("coord");
      for (const name of ["Safety rules", "Controls"]) {
        expect(await actions.createModuleAction(A.slug, c1, idle, fd({ name }))).toMatchObject({
          status: "success",
        });
      }
      [m1, m2] = await moduleIds(c1);
      expect(
        await actions.updateModuleAction(
          A.slug,
          m2,
          idle,
          fd({ name: "Controls & levers", description: "" }),
        ),
      ).toEqual({
        status: "success",
        message: "Module saved.",
      });
      expect(await actions.moveModuleAction(A.slug, m2, "up")).toMatchObject({ status: "success" });
      expect(await moduleIds(c1)).toEqual([m2, m1]);
      expect(
        await actions.createModuleAction(A.slug, c1, idle, fd({ name: "controls & LEVERS" })),
      ).toMatchObject({
        fieldErrors: { name: "A module with this name already exists in this course." },
      });
      const d = await views.getCoursePageData(await actor("assessor"), c1);
      expect(d.modules.map((m) => m.name)).toEqual(["Controls & levers", "Safety rules"]);
      expect(d.canManage).toBe(false);
    });

    it("a module reorder must list every module exactly once", async () => {
      const coord = await actor("coord");
      await expect(modulesSvc.reorderModules(coord, c1, [m1])).rejects.toThrow(
        "The new order must list every module of this course exactly once.",
      );
    });

    it("archived course: no new or unarchived modules; archived program: no new or unarchived courses", async () => {
      as("coord");
      expect(await actions.setModuleStatusAction(A.slug, m1, "archived")).toEqual({
        status: "success",
        message: "Module archived.",
      });
      expect(await actions.setCourseStatusAction(A.slug, c1, "archived")).toEqual({
        status: "success",
        message: "Course archived.",
      });
      expect(await actions.createModuleAction(A.slug, c1, idle, fd({ name: "New" }))).toMatchObject(
        {
          message: "Archived courses cannot receive new or unarchived modules.",
        },
      );
      expect(await actions.setModuleStatusAction(A.slug, m1, "active")).toMatchObject({
        message: "Archived courses cannot receive new or unarchived modules.",
      });

      await q("UPDATE programs SET status = 'archived' WHERE id = $1", [P]);
      expect(
        await actions.createCourseAction(A.slug, P, idle, fd({ name: "Later" })),
      ).toMatchObject({
        message: "Archived programs cannot receive new or unarchived courses.",
      });
      expect(await actions.setCourseStatusAction(A.slug, c1, "active")).toMatchObject({
        message: "Archived programs cannot receive new or unarchived courses.",
      });
      await q("UPDATE programs SET status = 'active' WHERE id = $1", [P]);
      expect(await actions.setCourseStatusAction(A.slug, c1, "active")).toMatchObject({
        message: "Course unarchived.",
      });
      expect(await actions.setModuleStatusAction(A.slug, m1, "active")).toMatchObject({
        message: "Module unarchived.",
      });
    });
  });

  describe("database protections (raw SQL as the app role)", () => {
    it("RLS: staff see courses; learners and other organizations see none", async () => {
      for (const u of ["owner", "coord", "assessor"] as const) {
        expect(
          await asApp(
            u,
            A.id,
            async (db) =>
              (await db.query("SELECT id FROM courses WHERE program_id = $1", [P])).rowCount,
          ),
        ).toBe(3);
      }
      expect(
        await asApp(
          "learner",
          A.id,
          async (db) => (await db.query("SELECT id FROM courses")).rowCount,
        ),
      ).toBe(0);
      expect(
        await asApp(
          "learner",
          A.id,
          async (db) => (await db.query("SELECT id FROM modules")).rowCount,
        ),
      ).toBe(0);
      expect(
        await asApp(
          "otherOwner",
          B.id,
          async (db) =>
            (await db.query("SELECT id FROM courses WHERE program_id = $1", [P])).rowCount,
        ),
      ).toBe(0);
      // Even naming A as the org context, a non-member sees nothing.
      expect(
        await asApp(
          "otherOwner",
          A.id,
          async (db) => (await db.query("SELECT id FROM courses")).rowCount,
        ),
      ).toBe(0);
    });

    it("RLS: assessors cannot insert or update; updates by them change nothing", async () => {
      await asApp("assessor", A.id, async (db) => {
        const ins = await attempt(
          db,
          "INSERT INTO courses (organization_id, program_id, name, position, created_by_user_id) VALUES ($1,$2,'X',50,$3)",
          [A.id, P, U.assessor.id],
        );
        expect(ins?.code).toBe("42501");
        const upd = await db.query("UPDATE courses SET name = 'Hacked' WHERE id = $1", [c1]);
        expect(upd.rowCount).toBe(0);
      });
    });

    it("no DELETE privilege; organization and parent cannot be changed", async () => {
      await asApp("owner", A.id, async (db) => {
        expect((await attempt(db, "DELETE FROM courses WHERE id = $1", [c1]))?.code).toBe("42501");
        expect((await attempt(db, "DELETE FROM modules"))?.code).toBe("42501");
        expect(
          (await attempt(db, "UPDATE courses SET program_id = $1 WHERE id = $2", [PB, c1]))?.code,
        ).toBe("42501");
        expect((await attempt(db, "UPDATE modules SET course_id = $1", [c2]))?.code).toBe("42501");
      });
    });

    it("two-column foreign keys: a course cannot point at another organization's program", async () => {
      // Owner of B, in B's context, inserting a course that names A's program.
      await asApp("otherOwner", B.id, async (db) => {
        const e = await attempt(
          db,
          "INSERT INTO courses (organization_id, program_id, name, position, created_by_user_id) VALUES ($1,$2,'X',0,$3)",
          [B.id, P, U.otherOwner.id],
        );
        expect(e?.code).toBe("23503");
      });
      // Even as the superuser (no RLS): the database itself refuses mismatched organizations.
      const e = await q(
        "INSERT INTO modules (organization_id, course_id, name, position) VALUES ($1,$2,'X',0)",
        [B.id, c1],
      ).catch((err) => err);
      expect(e.code).toBe("23503");
    });

    it("positions are unique per parent (checked at commit) and must be 0..9999", async () => {
      await asApp("owner", A.id, async (db) => {
        expect(
          (await attempt(db, "UPDATE courses SET position = -1 WHERE id = $1", [c1]))?.code,
        ).toBe("23514");
        await db.query("SET CONSTRAINTS courses_program_position_key IMMEDIATE");
        expect(
          (await attempt(db, "UPDATE courses SET position = 1 WHERE id = $1", [c1]))?.code,
        ).toBe("23505");
      });
    });

    it("a new course must be active (guard)", async () => {
      await asApp("owner", A.id, async (db) => {
        const e = await attempt(
          db,
          "INSERT INTO courses (organization_id, program_id, name, position, status, created_by_user_id) VALUES ($1,$2,'Y',60,'archived',$3)",
          [A.id, P, U.owner.id],
        );
        expect(e?.message).toBe("A new course or module must be active");
      });
    });
  });
});
