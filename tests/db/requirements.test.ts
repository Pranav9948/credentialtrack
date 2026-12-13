import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Credential requirements (Stage 7.5), real database, restricted app role: the Server Actions
 * with the real permission decision, the services, RLS, privileges, the guard, the foreign keys
 * that keep a required course in its program and a required module in its course, and the rule
 * that required courses/modules cannot be archived.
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

describe.skipIf(!hasTestDatabase)("credential requirements (real database)", () => {
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let views: typeof import("@/server/training/views");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t75-${run}-${label}`,
    email: `${label}.${run}@t75.example`,
    name: `T75 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    learner: mk("learner"),
    otherOwner: mk("otherowner"),
  };
  type Key = keyof typeof U;
  const A = { id: randomUUID(), slug: `t75-${run}-a` };
  const B = { id: randomUUID(), slug: `t75-${run}-b` };
  const P = randomUUID(); // program in A
  const P2 = randomUUID(); // second program in A
  const PB = randomUUID(); // program in B
  const C1 = randomUUID(); // course of P
  const C2 = randomUUID(); // course of P (archived)
  const CX = randomUUID(); // course of P2
  const CB = randomUUID(); // course of PB
  const M1 = randomUUID(); // module of C1
  const M2 = randomUUID(); // module of C1 (archived)
  const MX = randomUUID(); // module of CX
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
  const active = async () =>
    (
      await q(
        "SELECT kind, min_minutes, course_id, module_id FROM credential_requirements WHERE program_id = $1 AND status = 'active' ORDER BY kind, created_at",
        [P],
      )
    ).rows;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    actions = await import("@/app/org/[slug]/_training/actions");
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
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T75 A',$3), ($4,$5,'T75 B',$6)",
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
      "INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'Forklift'), ($3,$2,'Crane'), ($4,$5,'Beta')",
      [P, A.id, P2, PB, B.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position) VALUES
         ($1,$5,$6,'Theory',0), ($2,$5,$6,'Old course',1), ($3,$5,$7,'Crane basics',0), ($4,$8,$9,'Beta course',0)`,
      [C1, C2, CX, CB, A.id, P, P2, B.id, PB],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position) VALUES
         ($1,$4,$5,'Safety',0), ($2,$4,$5,'Old module',1), ($3,$4,$6,'Crane module',0)`,
      [M1, M2, MX, A.id, C1, CX],
    );
    await q("UPDATE modules SET status = 'archived' WHERE id = $1", [M2]);
    await q("UPDATE courses SET status = 'archived' WHERE id = $1", [C2]);
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t75-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.getDb().$client.end();
  });

  it("the picker offers only active courses and active modules of this program", async () => {
    const d = await views.getProgramPageData(await actor("coord"), P);
    expect(d.requirementOptions.courses.map((c) => c.id)).toEqual([C1]);
    expect(d.requirementOptions.modules.map((m) => m.id)).toEqual([M1]);
    expect(d.requirements).toEqual([]);
  });

  it("hours requirements are retired (Stage 12.12): no actions exist, nothing saved", async () => {
    expect(actions).not.toHaveProperty("setMinimumHoursAction");
    expect(actions).not.toHaveProperty("setCategoryHoursAction");
    expect(await active()).toEqual([]);
  });

  it("requires a course and a module; duplicates are friendly errors", async () => {
    as("coord");
    expect(await actions.addCourseRequirementAction(A.slug, P, idle, fd({ courseId: C1 }))).toEqual(
      {
        status: "success",
        message: "Course requirement added.",
      },
    );
    expect(await actions.addModuleRequirementAction(A.slug, P, idle, fd({ moduleId: M1 }))).toEqual(
      {
        status: "success",
        message: "Module requirement added.",
      },
    );
    expect(
      await actions.addCourseRequirementAction(A.slug, P, idle, fd({ courseId: C1 })),
    ).toMatchObject({
      fieldErrors: { courseId: "This course is already required." },
    });
    expect(
      await actions.addModuleRequirementAction(A.slug, P, idle, fd({ moduleId: M1 })),
    ).toMatchObject({
      fieldErrors: { moduleId: "This module is already required." },
    });
    const list = (await views.getProgramPageData(await actor("assessor"), P)).requirements;
    expect(list.map((r) => [r.kind, r.course?.name ?? null, r.module?.name ?? null])).toEqual([
      ["course", "Theory", null],
      ["module", "Theory", "Safety"],
    ]);
  });

  it("archived courses/modules cannot be required; another program's or org's are not found", async () => {
    as("coord");
    expect(
      await actions.addCourseRequirementAction(A.slug, P, idle, fd({ courseId: C2 })),
    ).toMatchObject({
      message: "Archived courses cannot be required.",
    });
    expect(
      await actions.addModuleRequirementAction(A.slug, P, idle, fd({ moduleId: M2 })),
    ).toMatchObject({
      message: "Archived modules cannot be required.",
    });
    expect(
      await actions.addCourseRequirementAction(A.slug, P, idle, fd({ courseId: CX })),
    ).toMatchObject({
      message: "Course not found in this program.",
    });
    expect(
      await actions.addModuleRequirementAction(A.slug, P, idle, fd({ moduleId: MX })),
    ).toMatchObject({
      message: "Module not found in this program.",
    });
    expect(
      await actions.addCourseRequirementAction(A.slug, P, idle, fd({ courseId: CB })),
    ).toMatchObject({
      message: "Course not found in this program.",
    });
  });

  it("a required module cannot be archived; archiving a course removes its requirements", async () => {
    as("coord");
    expect(await actions.setModuleStatusAction(A.slug, M1, "archived")).toMatchObject({
      status: "error",
      message: "This module is used by a credential requirement. Remove the requirement first.",
    });
    const before = (
      await q(
        "SELECT id FROM credential_requirements WHERE program_id = $1 AND status = 'active'",
        [P],
      )
    ).rows.map((r) => r.id as string);
    expect(before).toHaveLength(2);
    // Stage 13: archiving the course removes (archives) its course and module requirements.
    expect(await actions.setCourseStatusAction(A.slug, C1, "archived")).toMatchObject({
      status: "success",
    });
    expect(await active()).toEqual([]);
    const removed = (
      await q(
        `SELECT details->>'reason' AS reason FROM audit_events
          WHERE organization_id = $1 AND action = 'requirement.removed' AND target_id = ANY($2)`,
        [A.id, before],
      )
    ).rows;
    expect(removed.map((r) => r.reason)).toEqual(["course-archived", "course-archived"]);
    // Active again: the course is required again automatically; the module is added back.
    expect(await actions.setCourseStatusAction(A.slug, C1, "active")).toMatchObject({
      status: "success",
    });
    expect(
      await actions.addModuleRequirementAction(A.slug, P, idle, fd({ moduleId: M1 })),
    ).toMatchObject({ status: "success" });
    expect(await active()).toHaveLength(2);
  });

  it("assessors and learners cannot change requirements", async () => {
    for (const u of ["assessor", "learner"] as const) {
      as(u);
      expect(
        await actions.addCourseRequirementAction(A.slug, P, idle, fd({ courseId: C1 })),
      ).toMatchObject({
        message: "You do not have permission to manage credential requirements.",
      });
      expect(
        await actions.addCourseRequirementAction(A.slug, P2, idle, fd({ courseId: CX })),
      ).toMatchObject({
        status: "error",
      });
    }
    expect(await active()).toHaveLength(2);
  });

  it("another organization cannot see or change them", async () => {
    as("otherOwner");
    const [req] = (
      await q("SELECT id FROM credential_requirements WHERE program_id = $1 LIMIT 1", [P])
    ).rows;
    expect(await actions.removeRequirementAction(A.slug, req.id)).toMatchObject({
      message: "Organization not found.",
    });
    expect(await actions.removeRequirementAction(B.slug, req.id)).toMatchObject({
      message: "Requirement not found.",
    });
    expect(
      await actions.addCourseRequirementAction(B.slug, P, idle, fd({ courseId: C1 })),
    ).toMatchObject({
      message: "Program not found.",
    });
    await expect(views.getProgramPageData(await actor("otherOwner", B.slug), P)).rejects.toThrow(
      "Program not found.",
    );
  });

  it("removing keeps history, frees the course for archiving, and allows re-adding", async () => {
    as("coord");
    const ids = (
      await q(
        "SELECT id, kind FROM credential_requirements WHERE program_id = $1 AND status = 'active'",
        [P],
      )
    ).rows;
    for (const r of ids) {
      expect(await actions.removeRequirementAction(A.slug, r.id)).toEqual({
        status: "success",
        message: "Requirement removed.",
      });
    }
    expect(
      await actions.removeRequirementAction(A.slug, ids.find((r) => r.kind === "course").id),
    ).toMatchObject({
      message: "Removed requirements cannot be changed.",
    });
    expect(await actions.setModuleStatusAction(A.slug, M1, "archived")).toMatchObject({
      status: "success",
    });
    await actions.setModuleStatusAction(A.slug, M1, "active");
    expect(
      await actions.addCourseRequirementAction(A.slug, P, idle, fd({ courseId: C1 })),
    ).toMatchObject({ status: "success" });
    const all = (
      await q("SELECT count(*)::int AS n FROM credential_requirements WHERE program_id = $1", [P])
    ).rows[0].n;
    // The first course and module (removed when the course was archived), the course and module
    // required again (removed above), and the new course requirement.
    expect(all).toBe(5);
    const audit = (
      await q(
        "SELECT action FROM audit_events WHERE organization_id = $1 AND action LIKE 'requirement.%'",
        [A.id],
      )
    ).rows
      .map((r) => r.action)
      .sort();
    expect(audit).toEqual([
      ...Array(5).fill("requirement.created"),
      ...Array(4).fill("requirement.removed"),
    ]);
  });

  it("archived program: no new requirements", async () => {
    await q("UPDATE programs SET status = 'archived' WHERE id = $1", [P2]);
    as("coord");
    expect(
      await actions.addCourseRequirementAction(A.slug, P2, idle, fd({ courseId: CX })),
    ).toMatchObject({
      message: "Archived programs cannot receive new requirements.",
    });
    await q("UPDATE programs SET status = 'active' WHERE id = $1", [P2]);
  });

  describe("database protections (raw SQL as the app role)", () => {
    it("RLS: staff see requirements; learners and other organizations see none", async () => {
      expect(
        await asApp(
          "assessor",
          A.id,
          async (db) => (await db.query("SELECT id FROM credential_requirements")).rowCount,
        ),
      ).toBeGreaterThan(0);
      expect(
        await asApp(
          "learner",
          A.id,
          async (db) => (await db.query("SELECT id FROM credential_requirements")).rowCount,
        ),
      ).toBe(0);
      expect(
        await asApp(
          "otherOwner",
          A.id,
          async (db) => (await db.query("SELECT id FROM credential_requirements")).rowCount,
        ),
      ).toBe(0);
    });

    it("assessors cannot insert; nobody can delete or change the target", async () => {
      await asApp("assessor", A.id, async (db) => {
        const e = await attempt(
          db,
          "INSERT INTO credential_requirements (organization_id, program_id, kind, course_id, created_by_user_id) VALUES ($1,$2,'course',$3,$4)",
          [A.id, P2, CX, U.assessor.id],
        );
        expect(e?.code).toBe("42501");
      });
      await asApp("owner", A.id, async (db) => {
        expect((await attempt(db, "DELETE FROM credential_requirements"))?.code).toBe("42501");
        expect(
          (await attempt(db, "UPDATE credential_requirements SET course_id = $1", [CX]))?.code,
        ).toBe("42501");
        expect(
          (await attempt(db, "UPDATE credential_requirements SET kind = 'course'"))?.code,
        ).toBe("42501");
      });
    });

    it("foreign keys: a required course must be in the program; a module in its course", async () => {
      await asApp("owner", A.id, async (db) => {
        const wrongProgram = await attempt(
          db,
          "INSERT INTO credential_requirements (organization_id, program_id, kind, course_id, created_by_user_id) VALUES ($1,$2,'course',$3,$4)",
          [A.id, P, CX, U.owner.id],
        );
        expect(wrongProgram?.code).toBe("23503");
        const wrongCourse = await attempt(
          db,
          "INSERT INTO credential_requirements (organization_id, program_id, kind, course_id, module_id, created_by_user_id) VALUES ($1,$2,'module',$3,$4,$5)",
          [A.id, P, C1, MX, U.owner.id],
        );
        expect(wrongCourse?.code).toBe("23503");
        const badShape = await attempt(
          db,
          "INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes, course_id, created_by_user_id) VALUES ($1,$2,'min_hours',60,$3,$4)",
          [A.id, P2, CX, U.owner.id],
        );
        expect(badShape?.code).toBe("23514");
      });
      // Superuser, no RLS: another organization's course is still refused by the foreign key.
      const e = await q(
        "INSERT INTO credential_requirements (organization_id, program_id, kind, course_id) VALUES ($1,$2,'course',$3)",
        [A.id, P, CB],
      ).catch((err) => err);
      expect(e.code).toBe("23503");
    });
  });
});
