import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 11.2: assessment management (drizzle/0026_assessments.sql + assessments.ts) - privileges,
 * trusted functions, validation, guards, RLS, tenant isolation, audit, learner view, service,
 * API and Server Actions. Real test database, restricted app role.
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

describe.skipIf(!hasTestDatabase)("assessments (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let svc: typeof import("@/server/training/assessments");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let routes: Record<string, Record<string, Handler>>;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t112-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T112 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    l1: mk("l1"), // enrolled in K (program P)
    l2: mk("l2"), // enrolled in K2 (program P2)
    ownerB: mk("ownerb"),
  };
  type Who = keyof typeof U;
  const ROLE: Record<Who, string> = {
    owner: "owner",
    admin: "admin",
    coord: "coordinator",
    assessor: "assessor",
    l1: "learner",
    l2: "learner",
    ownerB: "owner",
  };
  const A = { id: randomUUID(), slug: `t112-${run}-a` };
  const B = { id: randomUUID(), slug: `t112-${run}-b` };
  const orgOf = (u: Who) => (u === "ownerB" ? B : A);
  const [P, P2, P3, PA, PB] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const [C1, C2, CX] = [randomUUID(), randomUUID(), randomUUID()];
  const [K, K2] = [randomUUID(), randomUUID()];
  const ENR: Record<string, string> = {};
  const idle = { status: "idle" as const };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: orgOf(u).id } });
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  const HAND_HYGIENE = [
    { name: "Hand preparation", maxPoints: 10 },
    { name: "Correct handwashing technique", maxPoints: 20 },
    { name: "Infection prevention", maxPoints: 20 },
    { name: "Final evaluation", maxPoints: 50 },
  ];
  const createSql = "SELECT app.assessment_create($1, $2, $3, $4, $5, $6, $7, $8::jsonb) AS id";

  async function asApp<T>(u: Who | null, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (u) {
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U[u].id, orgOf(u).id],
        );
      }
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  /** Superuser with u's app context: no grants or RLS - only guards and constraints apply. */
  async function asSuper<T>(u: Who, fn: (db: pg.PoolClient) => Promise<T>) {
    await q("BEGIN");
    try {
      await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
        U[u].id,
        orgOf(u).id,
      ]);
      return await fn(admin as unknown as pg.PoolClient);
    } finally {
      await q("ROLLBACK");
    }
  }
  const create = (u: Who, over: Partial<Record<string, unknown>> = {}) =>
    asApp(u, async (db) => {
      const v = {
        program: P,
        course: null as string | null,
        title: `Hand hygiene ${randomUUID().slice(0, 6)}`,
        description: null as string | null,
        passMark: 70,
        maxAttempts: 3,
        criteria: HAND_HYGIENE as unknown,
        ...over,
      };
      return attempt(db, createSql, [
        orgOf(u).id,
        v.program,
        v.course,
        v.title,
        v.description,
        v.passMark,
        v.maxAttempts,
        JSON.stringify(v.criteria),
      ]);
    });
  const audits = async (assessmentId: string) =>
    (
      await q(
        "SELECT action, actor_user_id, details FROM audit_events WHERE target_id = $1 ORDER BY created_at, id",
        [assessmentId],
      )
    ).rows;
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
      params: Promise.resolve({ slug: orgOf(u).slug, ...params }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  }
  const svcCreate = (u: Who, title: string, over: Record<string, unknown> = {}) =>
    svc.createAssessment(actor(u), P, {
      title,
      passMark: 70,
      maxAttempts: 3,
      criteria: HAND_HYGIENE,
      ...over,
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/assessments");
    actions = await import("@/app/org/[slug]/_training/actions");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    routes = {
      list: await import("@/app/api/v1/orgs/[slug]/programs/[programId]/assessments/route"),
      one: await import("@/app/api/v1/orgs/[slug]/assessments/[assessmentId]/route"),
      criteria: await import("@/app/api/v1/orgs/[slug]/assessments/[assessmentId]/criteria/route"),
      status: await import("@/app/api/v1/orgs/[slug]/assessments/[assessmentId]/status/route"),
      mine: await import("@/app/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/assessments/route"),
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
      `INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES
         ($1,$2,'T112 A',$5), ($3,$4,'T112 B',$6)`,
      [A.id, A.slug, B.id, B.slug, U.owner.id, U.ownerB.id],
    );
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        orgOf(u).id,
        U[u].id,
        ROLE[u],
      ]);
    }
    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$6,'Clinical Basics','active'), ($2,$6,'Second program','active'),
         ($3,$6,'Third program','active'), ($4,$6,'Old program','archived'),
         ($5,$7,'Org B program','active')`,
      [P, P2, P3, PA, PB, A.id, B.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position, status) VALUES
         ($1,$4,$5,'Infection control',0,'active'),
         ($2,$4,$5,'Old course',1,'active'),
         ($3,$4,$6,'Other program course',0,'active')`,
      [C1, C2, CX, A.id, P, P2],
    );
    // New courses must be active (courses guard): archive the old one afterwards.
    await q("UPDATE courses SET status = 'archived' WHERE id = $1", [C2]);
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$3,$4,'K', current_date - 30, current_date + 30, 'active'),
         ($2,$3,$5,'K2', current_date - 30, current_date + 30, 'active')`,
      [K, K2, A.id, P, P2],
    );
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const [l, k] of [
      ["l1", K],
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
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t112-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ----------------------------------------------------------------- database security
  describe("database: privileges, functions, RLS", () => {
    it("the app role can only READ the tables (no INSERT/UPDATE/DELETE, even as owner)", async () => {
      for (const t of ["assessments", "assessment_criteria"]) {
        const { rows } = await q(
          `SELECT privilege_type FROM information_schema.role_table_grants
            WHERE grantee = 'credentialtrack_app' AND table_name = $1 ORDER BY 1`,
          [t],
        );
        expect(
          rows.map((r) => r.privilege_type),
          t,
        ).toEqual(["SELECT"]);
      }
      await asApp("owner", async (db) => {
        expect(
          (
            await attempt(
              db,
              "INSERT INTO assessments (organization_id, program_id, title, pass_mark, max_attempts) VALUES ($1,$2,'x',50,1)",
              [A.id, P],
            )
          )?.code,
        ).toBe("42501");
        expect((await attempt(db, "DELETE FROM assessments"))?.code).toBe("42501");
        expect((await attempt(db, "UPDATE assessment_criteria SET max_points = 1"))?.code).toBe(
          "42501",
        );
      });
    });

    it("trusted functions: helper-role owner, fixed search_path, no PUBLIC execute, app may call only the five public ones", async () => {
      const { rows } = await q(
        `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig,
                p.proacl::text AS acl,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND (p.proname LIKE 'assessment%' OR p.proname = 'my_assessments')
          ORDER BY p.proname`,
      );
      expect(rows.map((r) => [r.proname, r.app])).toEqual([
        // Stage 11.3 (0027): attempt guards and the freeze helper - internal only.
        ["assessment_attempt_scores_guard", false],
        ["assessment_attempts_guard", false],
        ["assessment_create", true],
        ["assessment_criteria_guard", false],
        ["assessment_has_attempts", false],
        ["assessment_insert_criteria", false],
        ["assessment_replace_criteria", true],
        ["assessment_set_status", true],
        ["assessment_update", true],
        ["assessments_guard", false],
        ["my_assessments", true],
      ]);
      for (const r of rows) {
        expect(r, r.proname).toMatchObject({ prosecdef: true, owner: "credentialtrack_rls" });
        expect(r.proconfig).toEqual(["search_path=pg_catalog"]);
        expect(r.acl).not.toMatch(/(^|[{,])=X/);
      }
      const rls = await q(
        "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('assessments','assessment_criteria') ORDER BY 1",
      );
      expect(rls.rows.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
    });

    it("create: managers only, criteria in order, total possible points, audit without free text", async () => {
      const r = await asApp("coord", async (db) => {
        const id = (
          await db.query(createSql, [
            A.id,
            P,
            C1,
            "  Clinical Hand Hygiene  ",
            "Observed practical check",
            70,
            3,
            JSON.stringify(HAND_HYGIENE),
          ])
        ).rows[0].id as string;
        await db.query("COMMIT");
        return id;
      });
      const a = (await q("SELECT * FROM assessments WHERE id = $1", [r])).rows[0];
      expect(a).toMatchObject({
        title: "Clinical Hand Hygiene",
        course_id: C1,
        pass_mark: 70,
        max_attempts: 3,
        status: "active",
        created_by_user_id: U.coord.id,
      });
      const c = (
        await q(
          "SELECT position, name, max_points FROM assessment_criteria WHERE assessment_id = $1 ORDER BY position",
          [r],
        )
      ).rows;
      expect(c.map((x) => [x.position, x.name, x.max_points])).toEqual([
        [1, "Hand preparation", 10],
        [2, "Correct handwashing technique", 20],
        [3, "Infection prevention", 20],
        [4, "Final evaluation", 50],
      ]);
      expect(await audits(r)).toEqual([
        {
          action: "assessment.created",
          actor_user_id: U.coord.id,
          details: {
            assessmentId: r,
            programId: P,
            courseId: C1,
            passMark: 70,
            maxAttempts: 3,
            criteriaCount: 4,
            possiblePoints: 100,
          },
        },
      ]);
      for (const who of ["owner", "admin"] as const) {
        expect((await create(who)) ?? null).toBeNull(); // no error = created (rolled back)
      }
    });

    it("refused: assessor, learner, another organization, no context (function returns NULL)", async () => {
      for (const who of ["assessor", "l1"] as const) {
        await asApp(who, async (db) => {
          const row = await db.query(createSql, [
            A.id,
            P,
            null,
            "x",
            null,
            70,
            3,
            JSON.stringify(HAND_HYGIENE),
          ]);
          expect(row.rows[0].id, who).toBeNull();
        });
      }
      await asApp("ownerB", async (db) => {
        for (const org of [A.id, B.id]) {
          const row = await db.query(createSql, [
            org,
            P,
            null,
            "x",
            null,
            70,
            3,
            JSON.stringify(HAND_HYGIENE),
          ]);
          expect(row.rows[0].id).toBeNull();
        }
      });
      await asApp(null, async (db) => {
        const row = await db.query(createSql, [
          A.id,
          P,
          null,
          "x",
          null,
          70,
          3,
          JSON.stringify(HAND_HYGIENE),
        ]);
        expect(row.rows[0].id).toBeNull();
      });
      // Unknown program: NULL too.
      await asApp("coord", async (db) => {
        const row = await db.query(createSql, [
          A.id,
          randomUUID(),
          null,
          "x",
          null,
          70,
          3,
          JSON.stringify(HAND_HYGIENE),
        ]);
        expect(row.rows[0].id).toBeNull();
      });
    });

    it("validation in the database: pass mark, max attempts, criteria, points, names", async () => {
      const bad: [Record<string, unknown>, string][] = [
        [{ passMark: 0 }, "The pass mark must be a whole number from 1 to 100"],
        [{ passMark: 101 }, "The pass mark must be a whole number from 1 to 100"],
        [{ maxAttempts: 0 }, "Maximum attempts must be a whole number from 1 to 10"],
        [{ maxAttempts: 11 }, "Maximum attempts must be a whole number from 1 to 10"],
        [{ criteria: [] }, "An assessment needs 1 to 50 criteria"],
        [{ criteria: { name: "x", maxPoints: 1 } }, "An assessment needs 1 to 50 criteria"],
        [
          { criteria: Array.from({ length: 51 }, (_, i) => ({ name: `C${i}`, maxPoints: 1 })) },
          "An assessment needs 1 to 50 criteria",
        ],
        [
          {
            criteria: [
              { name: "Hand", maxPoints: 5 },
              { name: " hand ", maxPoints: 5 },
            ],
          },
          "Each criterion needs a different name",
        ],
        [
          { criteria: [{ name: "   ", maxPoints: 5 }] },
          "Each criterion needs a name of 1 to 200 characters",
        ],
        [{ criteria: [{ maxPoints: 5 }] }, "Each criterion needs a name of 1 to 200 characters"],
        [{ criteria: ["Hand"] }, "Each criterion needs a name of 1 to 200 characters"],
        [
          { criteria: [{ name: "x".repeat(201), maxPoints: 5 }] },
          "Each criterion needs a name of 1 to 200 characters",
        ],
        [
          { criteria: [{ name: "A", maxPoints: 0 }] },
          "Maximum points must be a whole number from 1 to 1000",
        ],
        [
          { criteria: [{ name: "A", maxPoints: 1001 }] },
          "Maximum points must be a whole number from 1 to 1000",
        ],
        [
          { criteria: [{ name: "A", maxPoints: -1 }] },
          "Maximum points must be a whole number from 1 to 1000",
        ],
        [
          { criteria: [{ name: "A", maxPoints: 1.5 }] },
          "Maximum points must be a whole number from 1 to 1000",
        ],
        [
          { criteria: [{ name: "A", maxPoints: "10" }] },
          "Maximum points must be a whole number from 1 to 1000",
        ],
        [{ criteria: [{ name: "A" }] }, "Maximum points must be a whole number from 1 to 1000"],
        [{ title: "   " }, 'violates check constraint "assessments_title_valid"'],
      ];
      for (const [over, message] of bad) {
        const e = await create("coord", over);
        expect(e?.message ?? "(created)", JSON.stringify(over).slice(0, 60)).toContain(message);
      }
    });

    it("course and program rules: course of the same program and active; program active", async () => {
      expect((await create("coord", { course: CX }))?.message).toBe(
        "The course must be an active course of this program",
      );
      expect((await create("coord", { course: C2 }))?.message).toBe(
        "The course must be an active course of this program",
      );
      expect((await create("coord", { program: PA }))?.message).toBe(
        "Archived programs cannot receive new or reactivated assessments",
      );
      // Another organization's program: not found (NULL), never created.
      await asApp("coord", async (db) => {
        const row = await db.query(createSql, [
          A.id,
          PB,
          null,
          "x",
          null,
          70,
          3,
          JSON.stringify(HAND_HYGIENE),
        ]);
        expect(row.rows[0].id).toBeNull();
      });
    });

    it("guards stop direct changes (superuser with the app context)", async () => {
      const a = await svcCreate("coord", `Guarded ${run}`);
      await asSuper("coord", async (db) => {
        expect(
          (await attempt(db, "UPDATE assessments SET program_id = $2 WHERE id = $1", [a.id, P2]))
            ?.message,
        ).toBe("An assessment cannot be moved to another program");
        expect(
          (
            await attempt(
              db,
              "INSERT INTO assessments (organization_id, program_id, title, pass_mark, max_attempts, status) VALUES ($1,$2,'x',50,1,'archived')",
              [A.id, P],
            )
          )?.message,
        ).toBe("A new assessment must be active");
        expect(
          (
            await attempt(
              db,
              "UPDATE assessment_criteria SET assessment_id = $2 WHERE assessment_id = $1",
              [a.id, randomUUID()],
            )
          )?.message,
        ).toBe("A criterion cannot be moved to another assessment");
        // 51st criterion refused.
        await db.query(
          `INSERT INTO assessment_criteria (organization_id, assessment_id, position, name, max_points)
           SELECT $1, $2, g, 'Extra ' || g, 1 FROM generate_series(5, 50) g`,
          [A.id, a.id],
        );
        expect(
          (
            await attempt(
              db,
              "INSERT INTO assessment_criteria (organization_id, assessment_id, position, name, max_points) VALUES ($1,$2,51,'Too many',1)",
              [A.id, a.id],
            )
          )?.message,
        ).toBe("An assessment can have at most 50 criteria");
      });
      // Archived: criteria cannot change at all.
      await svc.setAssessmentStatus(actor("coord"), a.id, "archived");
      await asSuper("coord", async (db) => {
        expect(
          (
            await attempt(
              db,
              "INSERT INTO assessment_criteria (organization_id, assessment_id, position, name, max_points) VALUES ($1,$2,9,'Late',1)",
              [A.id, a.id],
            )
          )?.message,
        ).toBe("Archived assessments cannot be changed");
        expect(
          (await attempt(db, "DELETE FROM assessment_criteria WHERE assessment_id = $1", [a.id]))
            ?.message,
        ).toBe("Archived assessments cannot be changed");
      });
    });

    it("RLS: staff read, learners and other organizations read nothing", async () => {
      const a = await svcCreate("coord", `Visible ${run}`);
      for (const who of ["owner", "admin", "coord", "assessor"] as const) {
        await asApp(who, async (db) => {
          expect(
            (await db.query("SELECT id FROM assessments WHERE id = $1", [a.id])).rowCount,
          ).toBe(1);
          expect(
            (await db.query("SELECT id FROM assessment_criteria WHERE assessment_id = $1", [a.id]))
              .rowCount,
          ).toBe(4);
        });
      }
      for (const who of ["l1", "ownerB", null] as const) {
        await asApp(who, async (db) => {
          expect(
            (await db.query("SELECT id FROM assessments WHERE id = $1", [a.id])).rowCount,
          ).toBe(0);
          expect(
            (await db.query("SELECT id FROM assessment_criteria WHERE assessment_id = $1", [a.id]))
              .rowCount,
          ).toBe(0);
        });
      }
    });
  });

  // --------------------------------------------------------------- updates and status
  describe("update, criteria and status (functions, audit)", () => {
    it("update: only changed field names audited; no change, no audit; managers only", async () => {
      const a = await svcCreate("coord", `Update ${run}`);
      const u = await svc.updateAssessment(actor("admin"), a.id, {
        title: `Updated ${run}`,
        passMark: 80,
        courseId: C1,
      });
      expect(u).toMatchObject({
        title: `Updated ${run}`,
        passMark: 80,
        courseId: C1,
        maxAttempts: 3,
      });
      await svc.updateAssessment(actor("admin"), a.id, { passMark: 80 }); // unchanged
      const ev = await audits(a.id);
      expect(ev.map((e) => e.action)).toEqual(["assessment.created", "assessment.updated"]);
      expect(ev[1].details).toEqual({
        assessmentId: a.id,
        fields: ["title", "courseId", "passMark"],
        passMark: 80,
        maxAttempts: 3,
      });
      expect(JSON.stringify(ev)).not.toContain("Updated");
      // Clearing the course and description works too.
      expect(
        await svc.updateAssessment(actor("coord"), a.id, { courseId: null, description: null }),
      ).toMatchObject({ courseId: null, description: null });
      // Assessor: the database refuses (NULL -> not found).
      await expect(
        svc.updateAssessment(actor("assessor"), a.id, { passMark: 50 }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("replace criteria: new list, new total, audited; archived assessments cannot change", async () => {
      const a = await svcCreate("coord", `Criteria ${run}`);
      const r = await svc.replaceAssessmentCriteria(actor("coord"), a.id, [
        { name: "Theory", maxPoints: 80 },
        { name: "Practical", maxPoints: 120 },
      ]);
      expect(r.criteria.map((c) => [c.position, c.name, c.maxPoints])).toEqual([
        [1, "Theory", 80],
        [2, "Practical", 120],
      ]);
      expect(r.possiblePoints).toBe(200);
      expect((await audits(a.id)).at(-1)).toMatchObject({
        action: "assessment.criteria_changed",
        details: { assessmentId: a.id, criteriaCount: 2, possiblePoints: 200 },
      });
      await svc.setAssessmentStatus(actor("coord"), a.id, "archived");
      for (const call of [
        () => svc.replaceAssessmentCriteria(actor("coord"), a.id, HAND_HYGIENE),
        () => svc.updateAssessment(actor("coord"), a.id, { passMark: 60 }),
      ]) {
        await expect(call()).rejects.toMatchObject({
          cause: expect.objectContaining({ message: "Archived assessments cannot be changed" }),
        });
      }
    });

    it("titles: unique among the program's ACTIVE assessments (ignoring case); archive frees the title", async () => {
      const title = `Unique ${run}`;
      const first = await svcCreate("coord", title);
      await expect(svcCreate("coord", title.toUpperCase())).rejects.toMatchObject({
        code: "CONFLICT",
        message: "An active assessment with this title already exists in this program.",
      });
      // Same title in another program is fine.
      await expect(
        svc.createAssessment(actor("coord"), P2, {
          title,
          passMark: 70,
          maxAttempts: 1,
          criteria: HAND_HYGIENE,
        }),
      ).resolves.toBeTruthy();
      await svc.setAssessmentStatus(actor("coord"), first.id, "archived");
      const second = await svcCreate("coord", title);
      expect(second.status).toBe("active");
      // Reactivating the archived one now clashes.
      await expect(
        svc.setAssessmentStatus(actor("coord"), first.id, "active"),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("two simultaneous creates with the same title: exactly one succeeds", async () => {
      const title = `Race ${run}`;
      const results = await Promise.allSettled([
        svcCreate("coord", title),
        svcCreate("owner", title),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ code: "CONFLICT" });
    });

    it("archive / reactivate: audited; unchanged status not audited; archived program blocks reactivation", async () => {
      const a = await svc.createAssessment(actor("coord"), P3, {
        title: `Status ${run}`,
        passMark: 50,
        maxAttempts: 2,
        criteria: [{ name: "Only", maxPoints: 10 }],
      });
      await svc.setAssessmentStatus(actor("owner"), a.id, "archived");
      await svc.setAssessmentStatus(actor("owner"), a.id, "archived");
      await svc.setAssessmentStatus(actor("owner"), a.id, "active");
      expect((await audits(a.id)).map((e) => e.action)).toEqual([
        "assessment.created",
        "assessment.archived",
        "assessment.reactivated",
      ]);
      await svc.setAssessmentStatus(actor("owner"), a.id, "archived");
      await q("UPDATE programs SET status = 'archived' WHERE id = $1", [P3]);
      await expect(svc.setAssessmentStatus(actor("owner"), a.id, "active")).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: "Archived programs cannot receive new or reactivated assessments",
        }),
      });
      await q("UPDATE programs SET status = 'active' WHERE id = $1", [P3]);
    });
  });

  // -------------------------------------------------------------------- learner view
  describe("learner view (app.my_assessments)", () => {
    it("a learner sees the active assessments of THEIR program, with criteria in order - nothing else", async () => {
      const a = await svcCreate("coord", `Learner view ${run}`, {
        courseId: C1,
        description: "Read the guide",
      });
      const archived = await svcCreate("coord", `Archived view ${run}`);
      await svc.setAssessmentStatus(actor("coord"), archived.id, "archived");
      const mine = await svc.listMyAssessments(actor("l1"), ENR.l1);
      const found = mine.find((m) => m.id === a.id);
      expect(found).toEqual({
        id: a.id,
        title: `Learner view ${run}`,
        description: "Read the guide",
        courseName: "Infection control",
        passMark: 70,
        maxAttempts: 3,
        possiblePoints: 100,
        criteria: HAND_HYGIENE,
      });
      expect(mine.some((m) => m.id === archived.id)).toBe(false);
      // l2 (other program) never sees program P's assessments.
      expect((await svc.listMyAssessments(actor("l2"), ENR.l2)).some((m) => m.id === a.id)).toBe(
        false,
      );
      // Another learner's enrollment / staff / other organization: not found or nothing.
      await expect(svc.listMyAssessments(actor("l2"), ENR.l1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(svc.listMyAssessments(actor("coord"), ENR.l1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(svc.listMyAssessments(actor("ownerB"), ENR.l1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await asApp("l2", async (db) => {
        expect(
          (await db.query("SELECT * FROM app.my_assessments($1, $2)", [A.id, ENR.l1])).rows,
        ).toEqual([]);
      });
    });
  });

  // ------------------------------------------------------------------------------ API
  describe("API", () => {
    it("create (201), list, get, patch, criteria, status - managers; assessors and learners 403", async () => {
      const created = await api(
        "list",
        "POST",
        "coord",
        { programId: P },
        {
          title: `Api ${run}`,
          passMark: 75,
          maxAttempts: 2,
          criteria: [
            { name: "Theory", maxPoints: 40 },
            { name: "Practice", maxPoints: 60 },
          ],
        },
      );
      expect(created.status).toBe(201);
      expect(created.body.data).toMatchObject({
        title: `Api ${run}`,
        possiblePoints: 100,
        criteriaCount: 2,
      });
      const id = created.body.data.id as string;
      const list = await api("list", "GET", "assessor", { programId: P });
      expect(list.status).toBe(200);
      expect(list.body.data.some((x: { id: string }) => x.id === id)).toBe(true);
      expect(
        (await api("one", "GET", "assessor", { assessmentId: id })).body.data.criteria,
      ).toHaveLength(2);
      expect(
        (await api("one", "PATCH", "admin", { assessmentId: id }, { maxAttempts: 4 })).body.data
          .maxAttempts,
      ).toBe(4);
      expect(
        (
          await api(
            "criteria",
            "PUT",
            "owner",
            { assessmentId: id },
            { criteria: [{ name: "All", maxPoints: 10 }] },
          )
        ).body.data.possiblePoints,
      ).toBe(10);
      expect(
        (await api("status", "POST", "coord", { assessmentId: id }, { status: "archived" })).body
          .data.status,
      ).toBe("archived");
      for (const who of ["assessor", "l1"] as const) {
        expect(
          (
            await api(
              "list",
              "POST",
              who,
              { programId: P },
              { title: "x", passMark: 1, maxAttempts: 1, criteria: [{ name: "a", maxPoints: 1 }] },
            )
          ).status,
        ).toBe(403);
        expect((await api("one", "PATCH", who, { assessmentId: id }, { passMark: 1 })).status).toBe(
          403,
        );
        expect(
          (await api("status", "POST", who, { assessmentId: id }, { status: "active" })).status,
        ).toBe(403);
      }
      expect((await api("list", "GET", "l1", { programId: P })).status).toBe(403);
    });

    it("validation 400, other organization 404, duplicate 409, rule 422", async () => {
      const base = { title: `Api2 ${run}`, passMark: 70, maxAttempts: 3, criteria: HAND_HYGIENE };
      for (const body of [
        { ...base, passMark: "70" },
        { ...base, passMark: 0 },
        { ...base, maxAttempts: 11 },
        { ...base, criteria: [] },
        { ...base, criteria: [{ name: "A", maxPoints: 1.5 }] },
        {
          ...base,
          criteria: [
            { name: "A", maxPoints: 5 },
            { name: "a", maxPoints: 5 },
          ],
        },
        { ...base, possiblePoints: 100 },
        { ...base, createdByUserId: U.owner.id },
      ]) {
        expect(
          (await api("list", "POST", "coord", { programId: P }, body)).status,
          JSON.stringify(body).slice(0, 80),
        ).toBe(400);
      }
      expect((await api("list", "POST", "ownerB", { programId: P }, base)).status).toBe(404);
      expect((await api("list", "POST", "coord", { programId: P }, base)).status).toBe(201);
      expect((await api("list", "POST", "coord", { programId: P }, base)).status).toBe(409);
      const archived = await api("list", "POST", "coord", { programId: PA }, base);
      expect(archived.status).toBe(422);
      expect(archived.body.error.message).toBe(
        "Archived programs cannot receive new or reactivated assessments.",
      );
      expect((await api("one", "GET", "ownerB", { assessmentId: randomUUID() })).status).toBe(404);
    });

    it("learner route: own enrollment 200, someone else's 404, staff 403", async () => {
      expect((await api("mine", "GET", "l1", { enrollmentId: ENR.l1 })).status).toBe(200);
      expect((await api("mine", "GET", "l2", { enrollmentId: ENR.l1 })).status).toBe(404);
      expect((await api("mine", "GET", "coord", { enrollmentId: ENR.l1 })).status).toBe(403);
    });
  });

  // -------------------------------------------------------------------- Server Actions
  describe("Server Actions", () => {
    it("create from the form (blank criterion rows ignored); assessor refused; invalid input explained", async () => {
      const fd = new FormData();
      fd.set("title", `Form ${run}`);
      fd.set("passMark", "70");
      fd.set("maxAttempts", "2");
      fd.set("courseId", "");
      for (const [name, pts] of [
        ["Hand preparation", "10"],
        ["", ""],
        ["Final evaluation", "90"],
      ]) {
        fd.append("criterionName", name);
        fd.append("criterionPoints", pts);
      }
      as("coord");
      expect(await actions.createAssessmentAction(A.slug, P, idle, fd)).toEqual({
        status: "success",
        message: `Assessment "Form ${run}" created: 2 criteria, 100 points in total.`,
      });
      as("assessor");
      expect(await actions.createAssessmentAction(A.slug, P, idle, fd)).toEqual({
        status: "error",
        message: "Only coordinators, admins and owners can manage assessments.",
      });
      as("coord");
      const bad = new FormData();
      bad.set("title", `Form bad ${run}`);
      bad.set("passMark", "150");
      bad.set("maxAttempts", "2");
      bad.append("criterionName", "A");
      bad.append("criterionPoints", "abc");
      const res = await actions.createAssessmentAction(A.slug, P, idle, bad);
      expect(res).toMatchObject({ status: "error" });
      expect(Object.values(res.fieldErrors ?? {})).toEqual(
        expect.arrayContaining([
          "The pass mark must be a whole number from 1 to 100.",
          "Maximum points must be a whole number from 1 to 1000.",
        ]),
      );
    });
  });
});
