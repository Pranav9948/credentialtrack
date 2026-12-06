import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 11.4: new requirement kinds (pass_assessment, minimum_programme_duration) and program
 * certificate settings (drizzle/0028_new_requirement_types.sql). Database enforcement, services,
 * progress (staff, learner, live snapshot), Server Actions and API. Real test database.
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

describe.skipIf(!hasTestDatabase)("new requirement kinds (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  type Assessment = import("@/server/training/assessments").Assessment;
  let req: typeof import("@/server/training/requirements");
  let asm: typeof import("@/server/training/assessments");
  let att: typeof import("@/server/training/assessment-attempts");
  let prog: typeof import("@/server/training/progress");
  let programsSvc: typeof import("@/server/training/programs");
  let snapshot: typeof import("@/server/realtime/snapshot");
  let hours: typeof import("@/server/training/hours");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let routes: Record<string, Record<string, Handler>>;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t114-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T114 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    l1: mk("l1"), // K (program P) and K3 (program P, second enrollment)
    l2: mk("l2"), // K
    l3: mk("l3"), // K2 (program P2)
    ownerB: mk("ownerb"),
    lB: mk("lb"), // KB (organization B)
  };
  type Who = keyof typeof U;
  const ROLE: Record<Who, "owner" | "admin" | "coordinator" | "assessor" | "learner"> = {
    owner: "owner",
    admin: "admin",
    coord: "coordinator",
    assessor: "assessor",
    l1: "learner",
    l2: "learner",
    l3: "learner",
    ownerB: "owner",
    lB: "learner",
  };
  const A = { id: randomUUID(), slug: `t114-${run}-a` };
  const B = { id: randomUUID(), slug: `t114-${run}-b` };
  const inB = (u: Who) => u === "ownerB" || u === "lB";
  const orgOf = (u: Who) => (inB(u) ? B : A);
  // P: main program; P2: second program; PX: program for isolated combination tests; PB: org B.
  const [P, P2, PX, PB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [K, K2, K3, KX, KB] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const C1 = randomUUID(); // course of PX
  const ENR: Record<string, string> = {};
  const idle = { status: "idle" as const };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: orgOf(u).id }, role: ROLE[u] });
  /** OrgAccess-like actor for the progress loaders. */
  const access = (u: Who) =>
    ({
      ...actor(u),
      org: { id: orgOf(u).id, slug: orgOf(u).slug, name: "x", status: "active" },
    }) as unknown as import("@/server/authz/org-access").OrgAccess;
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  const ONE = [{ name: "Only", maxPoints: 10 }];

  async function asApp<T>(u: Who | null, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (u) await setCtx(db, u);
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  const setCtx = (db: pg.PoolClient, u: Who) =>
    db.query("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
      U[u].id,
      orgOf(u).id,
    ]);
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
  const newAssessment = (program = P, by: Who = "coord", maxAttempts = 5): Promise<Assessment> =>
    asm.createAssessment(actor(by), program, {
      title: `Assessment ${randomUUID().slice(0, 8)}`,
      passMark: 70,
      maxAttempts,
      criteria: ONE,
    });
  /** Records an attempt worth `points`/10 (pass mark 70%) for a learner's enrollment. */
  const record = (enrollment: string, a: Assessment, points: number, by: Who = "coord") =>
    att.recordAttempt(actor(by), ENR[enrollment], a.id, {
      scores: [{ criterionId: a.criteria[0].id, points }],
    });
  const rawError = async (p: Promise<unknown>) => {
    try {
      await p;
      return "(no error)";
    } catch (e) {
      const err = e as { message: string; cause?: { message?: string } };
      return err.cause?.message ?? err.message;
    }
  };
  /** Sets an enrollment's date to now() - interval (superuser; triggers off for this statement). */
  const backdate = async (enrollment: string, interval: string) => {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      await q("UPDATE enrollments SET created_at = now() - $2::interval WHERE id = $1", [
        ENR[enrollment],
        interval,
      ]);
      await q("COMMIT");
    } catch (e) {
      await q("ROLLBACK");
      throw e;
    }
  };
  /** Removes every active requirement of a program (as the coordinator, through the service). */
  const clearRequirements = async (program: string) => {
    for (const r of await req.listRequirements(actor("coord"), program)) {
      await req.removeRequirement(actor("coord"), r.id);
    }
  };
  const itemOf = async (enrollment: string, requirementId: string) => {
    const p = await prog.getEnrollmentProgress(access("coord"), ENR[enrollment]);
    return p.enrollment.progress.items.find((i) => i.requirementId === requirementId);
  };
  const audits = (targetId: string) =>
    q(
      "SELECT action, actor_user_id, details FROM audit_events WHERE target_id = $1 ORDER BY created_at, id",
      [targetId],
    ).then((r) => r.rows);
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
    const request = new NextRequest("http://localhost:3000/api/v1/x", {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await routes[route][method](request, {
      params: Promise.resolve({ slug: orgOf(u).slug, ...params }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    req = await import("@/server/training/requirements");
    asm = await import("@/server/training/assessments");
    att = await import("@/server/training/assessment-attempts");
    prog = await import("@/server/training/progress");
    programsSvc = await import("@/server/training/programs");
    snapshot = await import("@/server/realtime/snapshot");
    hours = await import("@/server/training/hours");
    actions = await import("@/app/org/[slug]/_training/actions");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    routes = {
      program: await import("@/app/api/v1/orgs/[slug]/programs/[programId]/route"),
    } as unknown as Record<string, Record<string, Handler>>;
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 3 });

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
         ($1,$2,'T114 A',$5), ($3,$4,'T114 B',$6)`,
      [A.id, A.slug, B.id, B.slug, U.owner.id, U.ownerB.id],
    );
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        orgOf(u).id,
        U[u].id,
        ROLE[u],
      ]);
    }
    // Memberships one year old, so backdated enrollments still belong to the current membership
    // (learners only see enrollments created during their current membership).
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(
      "UPDATE memberships SET created_at = now() - interval '1 year' WHERE organization_id = ANY($1)",
      [[A.id, B.id]],
    );
    await q("COMMIT");
    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$5,'Clinical Basics','active'), ($2,$5,'Second program','active'),
         ($3,$5,'Combined program','active'), ($4,$6,'Org B program','active')`,
      [P, P2, PX, PB, A.id, B.id],
    );
    await q(
      "INSERT INTO courses (id, organization_id, program_id, name, position, status) VALUES ($1,$2,$3,'Infection control',0,'active')",
      [C1, A.id, PX],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$6,$7,'K', current_date - 30, current_date + 30, 'active'),
         ($2,$6,$8,'K2', current_date - 30, current_date + 30, 'active'),
         ($3,$6,$7,'K3', current_date - 30, current_date + 30, 'active'),
         ($4,$6,$9,'KX', current_date - 30, current_date + 30, 'active'),
         ($5,$10,$11,'KB', current_date - 30, current_date + 30, 'active')`,
      [K, K2, K3, KX, KB, A.id, P, P2, PX, B.id, PB],
    );
    const enroll = async (key: string, u: Who, cohort: string) => {
      await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
        inB(u) ? U.ownerB.id : U.owner.id,
        orgOf(u).id,
      ]);
      ENR[key] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [orgOf(u).id, cohort, U[u].id],
        )
      ).rows[0].id;
    };
    await enroll("l1", "l1", K);
    await enroll("l1k3", "l1", K3);
    await enroll("l2", "l2", K);
    await enroll("l3", "l3", K2);
    await enroll("l1x", "l1", KX);
    await enroll("lB", "lB", KB);
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t114-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------ database structure
  describe("database: enum, columns, privileges, functions, triggers", () => {
    it("requirement_kind has the two new values (appended); old values unchanged", async () => {
      const { rows } = await q("SELECT unnest(enum_range(NULL::requirement_kind))::text AS v");
      expect(rows.map((r) => r.v)).toEqual([
        "min_hours",
        "course",
        "module",
        "pass_assessment",
        "minimum_programme_duration",
        "category_hours",
      ]);
    });

    it("app role: new UPDATE columns only (min_days; certificate settings) - never assessment_id, hour_category or kind", async () => {
      const cols = async (table: string) =>
        (
          await q(
            `SELECT column_name FROM information_schema.column_privileges
              WHERE grantee = 'credentialtrack_app' AND table_name = $1 AND privilege_type = 'UPDATE'
              ORDER BY 1`,
            [table],
          )
        ).rows.map((r) => r.column_name);
      expect(await cols("credential_requirements")).toEqual(["min_days", "min_minutes", "status"]);
      expect(await cols("programs")).toEqual([
        "certificate_title",
        "certificate_validity_months",
        "code",
        "description",
        "name",
        "status",
      ]);
    });

    it("trusted functions: helper-role owner, fixed search_path, no PUBLIC execute, minimal app execute", async () => {
      const { rows } = await q(
        `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig,
                p.proacl::text AS acl,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app'
            AND p.proname IN ('lock_assessment_for_requirement', 'progress_bump_assessment_attempts',
                              'my_progress_requirements', 'cohort_progress_inputs',
                              'assessments_guard')
          ORDER BY p.proname`,
      );
      expect(rows.map((r) => [r.proname, r.app])).toEqual([
        ["assessments_guard", false],
        ["cohort_progress_inputs", true],
        ["lock_assessment_for_requirement", true],
        ["my_progress_requirements", true],
        ["progress_bump_assessment_attempts", false],
      ]);
      for (const r of rows) {
        expect(r, r.proname).toMatchObject({ prosecdef: true, owner: "credentialtrack_rls" });
        expect(r.proconfig).toEqual(["search_path=pg_catalog"]);
        expect(r.acl).not.toMatch(/(^|[{,])=X/);
      }
      // The requirements guard stays a caller-rights trigger function with a fixed search_path.
      const guard = (
        await q(
          `SELECT p.prosecdef, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'app' AND p.proname = 'credential_requirements_guard'`,
        )
      ).rows[0];
      expect(guard).toEqual({ prosecdef: false, proconfig: ["search_path=pg_catalog"] });
      // Attempts raise the live-progress revision (insert and update).
      const triggers = await q(
        `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.assessment_attempts'::regclass
            AND tgname LIKE 'progress_bump%' ORDER BY 1`,
      );
      expect(triggers.rows.map((r) => r.tgname)).toEqual([
        "progress_bump_insert",
        "progress_bump_update",
      ]);
    });

    it("lock helper: managers of the current organization only; NULL for others or other programs", async () => {
      const a = await newAssessment();
      const call = (db: pg.PoolClient, org: string, program: string) =>
        db
          .query("SELECT app.lock_assessment_for_requirement($1, $2, $3) AS s", [
            org,
            program,
            a.id,
          ])
          .then((r) => r.rows[0].s);
      await asApp("coord", async (db) => {
        expect(await call(db, A.id, P)).toBe("active");
        expect(await call(db, A.id, P2)).toBeNull();
      });
      for (const who of ["assessor", "l1", "ownerB"] as const) {
        await asApp(who, async (db) => expect(await call(db, A.id, P), who).toBeNull());
      }
    });
  });

  // ----------------------------------------------------- pass-assessment requirements
  describe("pass_assessment requirements: creation and database enforcement", () => {
    it("managers add one; listed with the assessment; audited without free text; duplicate 409", async () => {
      const a = await newAssessment();
      const r = await req.addAssessmentRequirement(actor("admin"), P, a.id);
      const list = await req.listRequirements(actor("assessor"), P);
      expect(list.find((x) => x.id === r.id)).toMatchObject({
        kind: "pass_assessment",
        assessment: { id: a.id, title: a.title, status: "active" },
        minDays: null,
        course: null,
        module: null,
        minMinutes: null,
      });
      expect(await audits(r.id)).toEqual([
        {
          action: "requirement.created",
          actor_user_id: U.admin.id,
          details: { programId: P, kind: "pass_assessment", assessmentId: a.id },
        },
      ]);
      await expect(req.addAssessmentRequirement(actor("coord"), P, a.id)).rejects.toMatchObject({
        code: "CONFLICT",
        message: "This assessment is already required.",
      });
      // Options no longer offer it.
      const options = await req.listRequirementOptions(actor("coord"), P);
      expect(options.assessments.some((x) => x.id === a.id)).toBe(false);
      await req.removeRequirement(actor("coord"), r.id);
      expect(
        (await req.listRequirementOptions(actor("coord"), P)).assessments.some(
          (x) => x.id === a.id,
        ),
      ).toBe(true);
    });

    it("refused: another program's or organization's assessment (404), archived assessment, assessor, learner", async () => {
      const other = await newAssessment(P2);
      await expect(req.addAssessmentRequirement(actor("coord"), P, other.id)).rejects.toMatchObject(
        {
          code: "NOT_FOUND",
        },
      );
      const bA = await newAssessment(PB, "ownerB");
      await expect(req.addAssessmentRequirement(actor("coord"), P, bA.id)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(req.addAssessmentRequirement(actor("ownerB"), P, bA.id)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      const archived = await newAssessment();
      await asm.setAssessmentStatus(actor("coord"), archived.id, "archived");
      expect(await rawError(req.addAssessmentRequirement(actor("coord"), P, archived.id))).toBe(
        "Only active assessments of this program can be required.",
      );
      const a = await newAssessment();
      for (const who of ["assessor", "l1"] as const) {
        await expect(req.addAssessmentRequirement(actor(who), P, a.id), who).rejects.toBeTruthy();
      }
      const n = await q(
        "SELECT count(*)::int AS n FROM credential_requirements WHERE assessment_id = ANY($1)",
        [[other.id, bA.id, archived.id, a.id]],
      );
      expect(n.rows[0].n).toBe(0);
    });

    it("database: direct inserts are checked (other program/org, archived, shape, roles, duplicates)", async () => {
      const a = await newAssessment();
      const other = await newAssessment(P2);
      const bA = await newAssessment(PB, "ownerB");
      const archived = await newAssessment();
      await asm.setAssessmentStatus(actor("coord"), archived.id, "archived");
      const ins = (db: pg.PoolClient, cols: Record<string, unknown>) => {
        const all = {
          organization_id: A.id,
          program_id: P,
          created_by_user_id: U.coord.id,
          ...cols,
        };
        const keys = Object.keys(all);
        return attempt(
          db,
          `INSERT INTO credential_requirements (${keys.join(", ")}) VALUES (${keys
            .map((_, i) => `$${i + 1}`)
            .join(", ")})`,
          Object.values(all),
        );
      };
      await asApp("coord", async (db) => {
        const guard = "Only active assessments of this program can be required";
        expect((await ins(db, { kind: "pass_assessment", assessment_id: other.id }))?.message).toBe(
          guard,
        );
        expect((await ins(db, { kind: "pass_assessment", assessment_id: bA.id }))?.message).toBe(
          guard,
        );
        expect(
          (await ins(db, { kind: "pass_assessment", assessment_id: archived.id }))?.message,
        ).toBe(guard);
        expect(
          (await ins(db, { kind: "pass_assessment", assessment_id: randomUUID() }))?.message,
        ).toBe(guard);
        // Shape: the kind decides which columns are set.
        for (const cols of [
          { kind: "pass_assessment" },
          { kind: "pass_assessment", assessment_id: a.id, min_days: 5 },
          { kind: "pass_assessment", assessment_id: a.id, min_minutes: 60 },
          { kind: "min_hours", min_minutes: 60, assessment_id: a.id },
          { kind: "course", course_id: randomUUID(), min_days: 3 },
        ]) {
          expect((await ins(db, cols))?.code, JSON.stringify(cols)).toBe("23514");
        }
        // Another organization's program and assessment: the guard refuses first (the lock helper
        // only answers for the caller's own organization); RLS would refuse it next.
        expect(
          (
            await ins(db, {
              organization_id: B.id,
              program_id: PB,
              kind: "pass_assessment",
              assessment_id: bA.id,
            })
          )?.message,
        ).toBe("Only active assessments of this program can be required");
        // Created by someone else: RLS.
        expect(
          (
            await ins(db, {
              kind: "pass_assessment",
              assessment_id: a.id,
              created_by_user_id: U.owner.id,
            })
          )?.code,
        ).toBe("42501");
        expect(await ins(db, { kind: "pass_assessment", assessment_id: a.id })).toBeNull();
        expect((await ins(db, { kind: "pass_assessment", assessment_id: a.id }))?.code).toBe(
          "23505",
        );
        // The assessment of a requirement never changes (no column privilege).
        expect(
          (
            await attempt(
              db,
              "UPDATE credential_requirements SET assessment_id = $1 WHERE assessment_id = $2",
              [other.id, a.id],
            )
          )?.code,
        ).toBe("42501");
      });
      for (const who of ["assessor", "l1"] as const) {
        await asApp(who, async (db) => {
          expect(
            (
              await ins(db, {
                kind: "pass_assessment",
                assessment_id: a.id,
                created_by_user_id: U[who].id,
              })
            )?.code,
            who,
            // The guard refuses first (the lock helper answers managers only); RLS is behind it.
          ).toMatch(/^(23514|42501)$/);
        });
      }
      // Neither left a row behind.
      expect(
        (
          await q(
            "SELECT count(*)::int AS n FROM credential_requirements WHERE assessment_id = $1 AND created_by_user_id <> $2",
            [a.id, U.coord.id],
          )
        ).rows[0].n,
      ).toBe(0);
      // Superuser (guards only): changing the assessment is refused by the guard too.
      const r = await req.addAssessmentRequirement(actor("coord"), P, a.id);
      await asSuper("coord", async (db) => {
        expect(
          (
            await attempt(
              db,
              "UPDATE credential_requirements SET assessment_id = NULL, kind = 'min_hours', min_minutes = 60 WHERE id = $1",
              [r.id],
            )
          )?.message,
        ).toBe("A requirement's program, kind and target cannot be changed");
      });
      await req.removeRequirement(actor("coord"), r.id);
    });

    it("a required assessment cannot be archived; removing the requirement allows it", async () => {
      const a = await newAssessment();
      const r = await req.addAssessmentRequirement(actor("coord"), P, a.id);
      expect(await rawError(asm.setAssessmentStatus(actor("coord"), a.id, "archived"))).toBe(
        "This assessment is used by a credential requirement. Remove the requirement first",
      );
      await req.removeRequirement(actor("coord"), r.id);
      expect((await asm.setAssessmentStatus(actor("coord"), a.id, "archived")).status).toBe(
        "archived",
      );
    });

    it("race: archiving waits for an in-flight requirement insert, then is refused", async () => {
      const a = await newAssessment();
      const c1 = await appPool.connect();
      const c2 = await appPool.connect();
      try {
        await c1.query("BEGIN");
        await setCtx(c1, "coord");
        await c1.query(
          "INSERT INTO credential_requirements (organization_id, program_id, kind, assessment_id, created_by_user_id) VALUES ($1,$2,'pass_assessment',$3,$4)",
          [A.id, P, a.id, U.coord.id],
        );
        await c2.query("BEGIN");
        await setCtx(c2, "owner");
        const pid2 = (await c2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        const archive = c2
          .query("SELECT app.assessment_set_status($1, $2, 'archived') AS id", [A.id, a.id])
          .then(
            () => null,
            (e: { message: string }) => e,
          );
        for (let i = 0; i < 100; i++) {
          const { rows } = await q("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [
            pid2,
          ]);
          if (rows[0]?.wait_event_type === "Lock") break;
          await new Promise((r) => setTimeout(r, 50));
        }
        await c1.query("COMMIT");
        expect((await archive)?.message).toBe(
          "This assessment is used by a credential requirement. Remove the requirement first",
        );
      } finally {
        await c1.query("ROLLBACK").catch(() => {});
        await c2.query("ROLLBACK").catch(() => {});
        c1.release();
        c2.release();
      }
      expect((await q("SELECT status FROM assessments WHERE id = $1", [a.id])).rows[0].status).toBe(
        "active",
      );
      await clearRequirements(P);
    });
  });

  // ------------------------------------------------------- minimum programme duration
  describe("minimum_programme_duration requirements", () => {
    it("set, change (audited from/to), unchanged (no audit), one per program", async () => {
      const first = await req.setMinimumDuration(actor("coord"), P2, 30);
      const again = await req.setMinimumDuration(actor("coord"), P2, 30);
      expect(again.id).toBe(first.id);
      const changed = await req.setMinimumDuration(actor("owner"), P2, 45);
      expect(changed).toEqual({ id: first.id, minDays: 45 });
      expect((await audits(first.id)).map((e) => [e.action, e.details])).toEqual([
        ["requirement.created", { programId: P2, kind: "minimum_programme_duration", minDays: 30 }],
        [
          "requirement.updated",
          { programId: P2, kind: "minimum_programme_duration", from: 30, to: 45 },
        ],
      ]);
      const list = await req.listRequirements(actor("coord"), P2);
      expect(list.filter((r) => r.kind === "minimum_programme_duration")).toHaveLength(1);
      // Database: a second active one is refused; values are 1..3650 whole days.
      await asApp("coord", async (db) => {
        const ins = (days: unknown) =>
          attempt(
            db,
            "INSERT INTO credential_requirements (organization_id, program_id, kind, min_days, created_by_user_id) VALUES ($1,$2,'minimum_programme_duration',$3,$4)",
            [A.id, P2, days, U.coord.id],
          );
        expect((await ins(10))?.code).toBe("23505");
        for (const bad of [0, -1, 3651, null]) {
          expect((await ins(bad))?.code, String(bad)).toBe("23514");
        }
        expect(
          (
            await attempt(db, "UPDATE credential_requirements SET min_days = 0 WHERE id = $1", [
              first.id,
            ])
          )?.code,
        ).toBe("23514");
      });
      await asApp("assessor", async (db) => {
        // Assessors cannot change it (RLS: no row to update).
        const r = await db.query("UPDATE credential_requirements SET min_days = 1 WHERE id = $1", [
          first.id,
        ]);
        expect(r.rowCount).toBe(0);
      });
      await expect(req.setMinimumDuration(actor("assessor"), P2, 5)).rejects.toBeTruthy();
      await expect(req.setMinimumDuration(actor("ownerB"), P2, 5)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await clearRequirements(P2);
    });

    it("the enrollment date is authoritative: forged on insert, cannot be changed by the app", async () => {
      await asApp("coord", async (db) => {
        const { rows } = await db.query(
          `INSERT INTO enrollments (organization_id, cohort_id, user_id, enrolled_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, '1999-01-01') RETURNING created_at, now() AS now`,
          [A.id, K2, U.l2.id, U.coord.id],
        );
        expect(new Date(rows[0].created_at).getTime()).toBe(new Date(rows[0].now).getTime());
        expect(
          (
            await attempt(db, "UPDATE enrollments SET created_at = '1999-01-01' WHERE id = $1", [
              ENR.l1,
            ])
          )?.code,
        ).toBe("42501");
      });
    });
  });

  // ------------------------------------------------------------------- progress
  describe("progress: pass assessment (staff loader, database results)", () => {
    it("no attempt / failed / passed / voided pass / pass again; other learners and enrollments never count", async () => {
      await clearRequirements(P);
      const a = await newAssessment(P, "coord", 6);
      const r = await req.addAssessmentRequirement(actor("coord"), P, a.id);
      const met = async (enrollment: string) => (await itemOf(enrollment, r.id))?.met;

      expect(await met("l1")).toBe(false); // no attempt
      await record("l1", a, 5); // 50%: failed
      expect(await met("l1")).toBe(false);
      const pass = await record("l1", a, 7); // 70%: passed
      expect(pass.passed).toBe(true);
      expect(await met("l1")).toBe(true);
      // Other learner in the same cohort, and the same learner's OTHER enrollment: not met.
      expect(await met("l2")).toBe(false);
      expect(await met("l1k3")).toBe(false);
      await att.voidAttempt(actor("coord"), pass.id, "Recorded for the wrong learner");
      expect(await met("l1")).toBe(false); // voided pass never counts
      await record("l1", a, 10); // a later valid pass
      expect(await met("l1")).toBe(true);

      // l2: failed then passed.
      await record("l2", a, 6);
      expect(await met("l2")).toBe(false);
      await record("l2", a, 9);
      expect(await met("l2")).toBe(true);

      // Cohort view agrees, item by item.
      const cohort = await prog.getCohortProgress(access("assessor"), K);
      const byEnrollment = Object.fromEntries(
        cohort.learners.map((l) => [
          l.enrollmentId,
          l.progress.items.find((i) => i.requirementId === r.id)?.met,
        ]),
      );
      expect(byEnrollment[ENR.l1]).toBe(true);
      expect(byEnrollment[ENR.l2]).toBe(true);
      expect(cohort.requirements.find((x) => x.id === r.id)?.assessment).toEqual({
        id: a.id,
        title: a.title,
      });
      await clearRequirements(P);
    });
  });

  describe("progress: minimum programme duration (database clock)", () => {
    it("below, just past and well past the minimum; elapsed days rounded down", async () => {
      await clearRequirements(P2);
      const r = await req.setMinimumDuration(actor("coord"), P2, 30);
      await backdate("l3", "29 days 23 hours");
      let item = await itemOf("l3", r.id);
      expect(item).toMatchObject({ met: false, elapsedDays: 29, requiredDays: 30 });
      await backdate("l3", "30 days 1 second");
      item = await itemOf("l3", r.id);
      expect(item).toMatchObject({ met: true, elapsedDays: 30 });
      await backdate("l3", "45 days");
      item = await itemOf("l3", r.id);
      expect(item).toMatchObject({ met: true, elapsedDays: 45, score: 1 });
      // The date it is met = enrollment date + 30 x 24 h.
      const enrolled = (await q("SELECT created_at FROM enrollments WHERE id = $1", [ENR.l3]))
        .rows[0].created_at as Date;
      expect(item?.metAt?.getTime()).toBe(enrolled.getTime() + 30 * 86_400_000);
      await clearRequirements(P2);
    });
  });

  describe("progress: several kinds together", () => {
    it("course + assessment + duration: incomplete until every one is met, then complete (100%)", async () => {
      await clearRequirements(PX);
      const a = await newAssessment(PX);
      await req.addCourseRequirement(actor("coord"), PX, C1);
      await req.addAssessmentRequirement(actor("coord"), PX, a.id);
      await req.setMinimumDuration(actor("coord"), PX, 10);
      await backdate("l1x", "1 day");
      const progress = async () =>
        (await prog.getEnrollmentProgress(access("coord"), ENR.l1x)).enrollment.progress;
      let p = await progress();
      expect(p).toMatchObject({ applicable: true, complete: false, metCount: 0, totalCount: 3 });
      expect(p.percent).toBe(3); // duration 1/10 of one item of three: floor(100 * 0.1 / 3)
      const { recordCompletion } = await import("@/server/training/completions");
      await recordCompletion(actor("coord"), ENR.l1x, { kind: "course", courseId: C1 });
      await record("l1x", a, 8);
      p = await progress();
      expect(p).toMatchObject({ complete: false, metCount: 2 });
      expect(p.percent).toBeLessThan(100);
      await backdate("l1x", "11 days");
      p = await progress();
      expect(p).toMatchObject({ complete: true, percent: 100, metCount: 3, totalCount: 3 });
      // The learner sees exactly the same result through their own (trusted) path.
      const mine = (await prog.getMyProgress(access("l1"))).enrollments.find(
        (e) => e.enrollmentId === ENR.l1x,
      )!;
      expect(mine.progress).toMatchObject({ complete: true, percent: 100, metCount: 3 });
      expect(mine.requirements.map((r) => r.kind)).toEqual([
        "minimum_programme_duration",
        "course",
        "pass_assessment",
      ]);
    });
  });

  // ------------------------------------------------------------------ learner view
  describe("learner view (app.my_progress_requirements)", () => {
    it("own requirements with the assessment title and met flag only; nothing for others", async () => {
      await clearRequirements(P);
      const a = await newAssessment();
      const r = await req.addAssessmentRequirement(actor("coord"), P, a.id);
      await req.setMinimumDuration(actor("coord"), P, 7);
      const t = await record("l1", a, 9);
      await q("UPDATE assessment_attempts SET note = NULL WHERE id = $1", [t.id]).catch(() => {});
      const rows = await asApp("l1", (db) =>
        db.query("SELECT * FROM app.my_progress_requirements($1, $2)", [A.id, ENR.l1]),
      );
      expect(Object.keys(rows.rows[0]).sort()).toEqual(
        [
          "assessment_id",
          "assessment_passed",
          "assessment_title",
          "course_id",
          "course_name",
          "hour_category",
          "id",
          "kind",
          "min_days",
          "min_minutes",
          "module_id",
          "module_name",
        ].sort(),
      );
      expect(
        rows.rows.map((x) => [x.kind, x.min_days, x.assessment_title, x.assessment_passed]),
      ).toEqual([
        ["minimum_programme_duration", 7, null, null],
        ["pass_assessment", null, a.title, true],
      ]);
      // l2 has not passed: false for them, through their own enrollment only.
      const l2rows = await asApp("l2", (db) =>
        db.query("SELECT kind, assessment_passed FROM app.my_progress_requirements($1, $2)", [
          A.id,
          ENR.l2,
        ]),
      );
      expect(l2rows.rows.find((x) => x.kind === "pass_assessment")?.assessment_passed).toBe(false);
      for (const who of ["l2", "coord", "ownerB", "lB"] as const) {
        await asApp(who, async (db) => {
          const res = await db.query("SELECT * FROM app.my_progress_requirements($1, $2)", [
            A.id,
            ENR.l1,
          ]);
          expect(res.rows, who).toEqual([]);
        });
      }
      // Learners still cannot read requirements, assessments or attempts directly.
      await asApp("l1", async (db) => {
        for (const table of ["credential_requirements", "assessments", "assessment_attempts"]) {
          expect((await db.query(`SELECT 1 FROM ${table}`)).rowCount, table).toBe(0);
        }
      });
      // Through the loader: met, with the requirement labelled by title.
      const mine = (await prog.getMyProgress(access("l1"))).enrollments.find(
        (e) => e.enrollmentId === ENR.l1,
      )!;
      expect(mine.progress?.items.find((i) => i.requirementId === r.id)?.met).toBe(true);
      expect(mine.requirements.find((x) => x.id === r.id)?.assessment?.title).toBe(a.title);
      await clearRequirements(P);
    });
  });

  // ------------------------------------------------------------------ live progress
  describe("live progress inputs (app.cohort_progress_inputs) and revisions", () => {
    it("include passed assessments (non-voided only), enrollment dates and database time; attempts raise the revision", async () => {
      await clearRequirements(P);
      const a = await newAssessment();
      const r = await req.addAssessmentRequirement(actor("coord"), P, a.id);
      const revision = async () =>
        Number(
          (
            await q(
              "SELECT revision FROM cohort_progress_revisions WHERE organization_id = $1 AND cohort_id = $2",
              [A.id, K],
            )
          ).rows[0]?.revision ?? 0,
        );
      const before = await revision();
      const t = await record("l2", a, 10);
      const afterRecord = await revision();
      expect(afterRecord).toBeGreaterThan(before);
      const inputs = async () =>
        asApp("coord", async (db) =>
          snapshot.cohortProgressInputsSchema.parse(
            (await db.query("SELECT app.cohort_progress_inputs($1, $2) AS j", [A.id, K])).rows[0].j,
          ),
        );
      let i = await inputs();
      expect(i.asOf).toBeInstanceOf(Date);
      expect(i.enrollments.every((e) => e.enrolledAt instanceof Date)).toBe(true);
      expect(i.requirements.find((x) => x.id === r.id)).toMatchObject({
        kind: "pass_assessment",
        assessmentId: a.id,
        minDays: null,
      });
      expect(i.passedAssessments).toContainEqual({ enrollmentId: ENR.l2, assessmentId: a.id });
      let snap = snapshot.buildCohortSnapshot(A.id, K, i);
      expect(snap.learners.find((l) => l.enrollmentId === ENR.l2)).toMatchObject({
        metCount: 1,
        totalCount: 1,
        complete: true,
      });
      await att.voidAttempt(actor("coord"), t.id, "Mistake");
      expect(await revision()).toBeGreaterThan(afterRecord);
      i = await inputs();
      expect(i.passedAssessments).not.toContainEqual({ enrollmentId: ENR.l2, assessmentId: a.id });
      snap = snapshot.buildCohortSnapshot(A.id, K, i);
      expect(snap.learners.find((l) => l.enrollmentId === ENR.l2)?.complete).toBe(false);
      // Still anonymous: no names, e-mails or user ids.
      const text = JSON.stringify(i);
      for (const u of [U.l1, U.l2]) {
        expect(text).not.toContain(u.id);
        expect(text).not.toContain(u.email);
      }
      await clearRequirements(P);
    });
  });

  // ------------------------------------------------------------------ category hours
  describe("category_hours requirements", () => {
    it("set and change per category (audited), coexists with minimum hours; refusals", async () => {
      await clearRequirements(P2);
      const practical = await req.setCategoryHours(actor("coord"), P2, "practical", 1);
      expect(practical.minMinutes).toBe(60);
      expect((await req.setCategoryHours(actor("coord"), P2, "practical", 1)).id).toBe(
        practical.id,
      );
      await req.setCategoryHours(actor("owner"), P2, "practical", 1.5);
      const classroom = await req.setCategoryHours(actor("admin"), P2, "classroom", 2);
      expect(classroom.id).not.toBe(practical.id);
      const total = await req.setMinimumHours(actor("coord"), P2, 10);
      expect((await audits(practical.id)).map((e) => [e.action, e.details])).toEqual([
        [
          "requirement.created",
          { programId: P2, kind: "category_hours", hourCategory: "practical", minMinutes: 60 },
        ],
        [
          "requirement.updated",
          { programId: P2, kind: "category_hours", hourCategory: "practical", from: 60, to: 90 },
        ],
      ]);
      // The minimum hours requirement keeps its own audit shape (no category).
      expect((await audits(total.id))[0].details).toEqual({
        programId: P2,
        kind: "min_hours",
        minMinutes: 600,
      });
      const list = await req.listRequirements(actor("assessor"), P2);
      expect(list.map((r) => [r.kind, r.hourCategory, r.minMinutes])).toEqual([
        ["min_hours", null, 600],
        ["category_hours", "classroom", 120],
        ["category_hours", "practical", 90],
      ]);
      await expect(
        req.setCategoryHours(actor("assessor"), P2, "online", 1),
        "assessor",
      ).rejects.toBeTruthy();
      await expect(req.setCategoryHours(actor("ownerB"), P2, "online", 1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(req.categoryHoursSchema.safeParse({ category: "lecture", hours: 1 }).success).toBe(
        false,
      );
      await clearRequirements(P2);
    });

    it("database: one active per category; shape; the category never changes", async () => {
      await clearRequirements(P2);
      const r = await req.setCategoryHours(actor("coord"), P2, "online", 3);
      await asApp("coord", async (db) => {
        const ins = (cols: Record<string, unknown>) => {
          const all = {
            organization_id: A.id,
            program_id: P2,
            kind: "category_hours",
            created_by_user_id: U.coord.id,
            ...cols,
          };
          const keys = Object.keys(all);
          return attempt(
            db,
            `INSERT INTO credential_requirements (${keys.join(", ")}) VALUES (${keys
              .map((_, i) => `$${i + 1}`)
              .join(", ")})`,
            Object.values(all),
          );
        };
        expect((await ins({ hour_category: "online", min_minutes: 60 }))?.code).toBe("23505");
        for (const cols of [
          { min_minutes: 60 },
          { hour_category: "practical" },
          { hour_category: "practical", min_minutes: 0 },
          { hour_category: "practical", min_minutes: 600001 },
          { hour_category: "practical", min_minutes: 60, min_days: 5 },
          { kind: "min_hours", hour_category: "practical", min_minutes: 60 },
        ]) {
          expect((await ins(cols))?.code, JSON.stringify(cols)).toBe("23514");
        }
        expect(
          (
            await attempt(
              db,
              "UPDATE credential_requirements SET hour_category = 'classroom' WHERE id = $1",
              [r.id],
            )
          )?.code,
        ).toBe("42501");
      });
      await asSuper("coord", async (db) => {
        expect(
          (
            await attempt(
              db,
              "UPDATE credential_requirements SET hour_category = 'classroom' WHERE id = $1",
              [r.id],
            )
          )?.message,
        ).toBe("A requirement's program, kind and target cannot be changed");
      });
      await clearRequirements(P2);
    });

    it("progress counts APPROVED minutes in that category only: not pending, rejected, revoked or other categories", async () => {
      await clearRequirements(P2);
      const r = await req.setCategoryHours(actor("coord"), P2, "practical", 1); // 60 min
      const today = (await q("SELECT current_date::text AS d")).rows[0].d as string;
      const log = (category: "practical" | "classroom", minutes: number) =>
        hours.logHours(actor("l3"), ENR.l3, {
          activityDate: today,
          minutes,
          description: "Ward round",
          category,
        });
      const item = () => itemOf("l3", r.id);

      const p1 = await log("practical", 30);
      expect(await item()).toMatchObject({ met: false, approvedMinutes: 0 }); // pending
      await hours.reviewHours(actor("coord"), p1.id, "approved", null);
      expect(await item()).toMatchObject({ met: false, approvedMinutes: 30, score: 0.5 });
      const c1 = await log("classroom", 45);
      await hours.reviewHours(actor("coord"), c1.id, "approved", null);
      expect(await item()).toMatchObject({ approvedMinutes: 30, hourCategory: "practical" });
      const p2 = await log("practical", 40);
      await hours.reviewHours(actor("coord"), p2.id, "rejected", "Duplicate");
      expect((await item())?.approvedMinutes).toBe(30);
      const p3 = await log("practical", 30);
      await hours.reviewHours(actor("coord"), p3.id, "approved", null);
      expect(await item()).toMatchObject({ met: true, approvedMinutes: 60, score: 1 });

      // Learner: same answer through their own path; the function says which category.
      const mine = async () =>
        (await prog.getMyProgress(access("l3"))).enrollments.find(
          (e) => e.enrollmentId === ENR.l3,
        )!;
      expect((await mine()).progress?.items.find((i) => i.requirementId === r.id)?.met).toBe(true);
      expect((await mine()).requirements.find((x) => x.id === r.id)?.hourCategory).toBe(
        "practical",
      );

      // Live inputs: approved minutes per category; the snapshot agrees.
      const inputs = await asApp("coord", async (db) =>
        snapshot.cohortProgressInputsSchema.parse(
          (await db.query("SELECT app.cohort_progress_inputs($1, $2) AS j", [A.id, K2])).rows[0].j,
        ),
      );
      expect(inputs.enrollments.find((e) => e.id === ENR.l3)?.approvedByCategory).toEqual({
        practical: 60,
        classroom: 45,
      });
      expect(inputs.requirements.find((x) => x.id === r.id)?.hourCategory).toBe("practical");
      const snap = snapshot.buildCohortSnapshot(A.id, K2, inputs);
      expect(snap.learners.find((l) => l.enrollmentId === ENR.l3)?.complete).toBe(true);

      // A revoked approval stops counting everywhere.
      await hours.revokeApproval(actor("coord"), p3.id, "Recorded twice");
      expect(await item()).toMatchObject({ met: false, approvedMinutes: 30 });
      expect((await mine()).progress?.items.find((i) => i.requirementId === r.id)?.met).toBe(false);
      const after = await asApp("coord", async (db) =>
        snapshot.cohortProgressInputsSchema.parse(
          (await db.query("SELECT app.cohort_progress_inputs($1, $2) AS j", [A.id, K2])).rows[0].j,
        ),
      );
      expect(after.enrollments.find((e) => e.id === ENR.l3)?.approvedByCategory).toEqual({
        practical: 30,
        classroom: 45,
      });
      await clearRequirements(P2);
    });

    it("Server Action: managers set it; others refused; invalid input explained", async () => {
      const fd = (entries: Record<string, string>) => {
        const f = new FormData();
        for (const [k, v] of Object.entries(entries)) f.set(k, v);
        return f;
      };
      as("coord");
      expect(
        await actions.setCategoryHoursAction(
          A.slug,
          P2,
          idle,
          fd({ category: "online", hours: "4" }),
        ),
      ).toEqual({
        status: "success",
        message: "Minimum set to 4 approved Online / self-study hours.",
      });
      for (const bad of [
        { category: "lecture", hours: "4" },
        { category: "online", hours: "0" },
        { category: "online", hours: "1.1" },
        { hours: "4" },
      ] as Record<string, string>[]) {
        expect(
          await actions.setCategoryHoursAction(A.slug, P2, idle, fd(bad)),
          JSON.stringify(bad),
        ).toMatchObject({ status: "error" });
      }
      as("assessor");
      expect(
        await actions.setCategoryHoursAction(
          A.slug,
          P2,
          idle,
          fd({ category: "online", hours: "4" }),
        ),
      ).toEqual({
        status: "error",
        message: "You do not have permission to manage credential requirements.",
      });
      await clearRequirements(P2);
    });
  });

  // ------------------------------------------------------------- certificate settings
  describe("program certificate settings", () => {
    it("defaults, valid changes (audited by field name), never-expires, database checks", async () => {
      const p = await programsSvc.getProgram(actor("coord"), P);
      expect(p).toMatchObject({
        certificateTitle: "Certificate of Completion",
        certificateValidityMonths: null,
      });
      const u = await programsSvc.updateProgram(actor("coord"), P, {
        certificateTitle: "Certificate in Clinical Training",
        certificateValidityMonths: 24,
      });
      expect(u).toMatchObject({
        certificateTitle: "Certificate in Clinical Training",
        certificateValidityMonths: 24,
      });
      const ev = (await audits(P)).filter((e) => e.action === "program.updated").at(-1);
      expect(ev?.details).toEqual({ fields: ["certificateTitle", "certificateValidityMonths"] });
      expect(JSON.stringify(ev)).not.toContain("Clinical Training");
      // Back to "never expires".
      expect(
        (await programsSvc.updateProgram(actor("admin"), P, { certificateValidityMonths: null }))
          .certificateValidityMonths,
      ).toBeNull();
      await asApp("coord", async (db) => {
        for (const [sql, value] of [
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", "  "],
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", "x".repeat(201)],
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", " padded "],
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", "bad\u0007title"],
          ["UPDATE programs SET certificate_validity_months = $2 WHERE id = $1", 0],
          ["UPDATE programs SET certificate_validity_months = $2 WHERE id = $1", 121],
          ["UPDATE programs SET certificate_title = $2 WHERE id = $1", null],
        ] as const) {
          expect((await attempt(db, sql, [P, value]))?.code, String(value)).toMatch(/23514|23502/);
        }
      });
      // Assessors and learners cannot change them (RLS); other organizations see nothing.
      for (const who of ["assessor", "l1", "ownerB"] as const) {
        await asApp(who, async (db) => {
          const r = await db.query(
            "UPDATE programs SET certificate_title = 'Hacked' WHERE id = $1",
            [P],
          );
          expect(r.rowCount, who).toBe(0);
        });
      }
      expect(
        (await q("SELECT certificate_title FROM programs WHERE id = $1", [P])).rows[0],
      ).toEqual({
        certificate_title: "Certificate in Clinical Training",
      });
    });

    it("API: PATCH validates (400), managers only (403), other organization 404", async () => {
      const ok = await api(
        "program",
        "PATCH",
        "owner",
        { programId: P2 },
        {
          certificateTitle: "  Advanced Clinical Practice Certificate  ",
          certificateValidityMonths: 12,
        },
      );
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({
        certificateTitle: "Advanced Clinical Practice Certificate",
        certificateValidityMonths: 12,
      });
      for (const body of [
        { certificateTitle: "" },
        { certificateTitle: "   " },
        { certificateTitle: "x".repeat(201) },
        { certificateTitle: "line\nbreak" },
        { certificateValidityMonths: 0 },
        { certificateValidityMonths: 121 },
        { certificateValidityMonths: 1.5 },
        { certificateValidityMonths: "12" },
      ]) {
        expect(
          (await api("program", "PATCH", "owner", { programId: P2 }, body)).status,
          JSON.stringify(body).slice(0, 40),
        ).toBe(400);
      }
      expect(
        (
          await api(
            "program",
            "PATCH",
            "owner",
            { programId: P2 },
            { certificateValidityMonths: null },
          )
        ).body.data.certificateValidityMonths,
      ).toBeNull();
      for (const who of ["assessor", "l1"] as const) {
        expect(
          (await api("program", "PATCH", who, { programId: P2 }, { certificateTitle: "x" })).status,
          who,
        ).toBe(403);
      }
      expect(
        (await api("program", "PATCH", "ownerB", { programId: P2 }, { certificateTitle: "x" }))
          .status,
      ).toBe(404);
      expect((await api("program", "GET", "assessor", { programId: P2 })).body.data).toMatchObject({
        certificateTitle: "Advanced Clinical Practice Certificate",
      });
    });
  });

  // ------------------------------------------------------------------ Server Actions
  describe("Server Actions", () => {
    it("minimum duration, assessment requirement and certificate settings; refusals explained", async () => {
      await clearRequirements(P);
      const fd = (entries: Record<string, string>) => {
        const f = new FormData();
        for (const [k, v] of Object.entries(entries)) f.set(k, v);
        return f;
      };
      as("coord");
      expect(await actions.setMinimumDurationAction(A.slug, P, idle, fd({ days: "30" }))).toEqual({
        status: "success",
        message: "Minimum duration set to 30 days.",
      });
      for (const bad of ["0", "1.5", "abc", "3651", ""]) {
        expect(
          await actions.setMinimumDurationAction(A.slug, P, idle, fd({ days: bad })),
          bad,
        ).toMatchObject({ status: "error" });
      }
      const a = await newAssessment();
      expect(
        await actions.addAssessmentRequirementAction(A.slug, P, idle, fd({ assessmentId: a.id })),
      ).toEqual({ status: "success", message: "Assessment requirement added." });
      expect(
        await actions.updateCertificateSettingsAction(
          A.slug,
          P,
          idle,
          fd({ certificateTitle: "Certificate of Completion", certificateValidityMonths: "" }),
        ),
      ).toEqual({
        status: "success",
        message: 'Certificate settings saved: "Certificate of Completion", never expires.',
      });
      expect(
        await actions.updateCertificateSettingsAction(
          A.slug,
          P,
          idle,
          fd({ certificateTitle: "", certificateValidityMonths: "500" }),
        ),
      ).toMatchObject({ status: "error" });
      for (const who of ["assessor", "l1"] as const) {
        as(who);
        expect(
          await actions.setMinimumDurationAction(A.slug, P, idle, fd({ days: "5" })),
          who,
        ).toEqual({
          status: "error",
          message: "You do not have permission to manage credential requirements.",
        });
        expect(
          await actions.updateCertificateSettingsAction(
            A.slug,
            P,
            idle,
            fd({ certificateTitle: "x" }),
          ),
        ).toEqual({
          status: "error",
          message: "You do not have permission to change certificate settings.",
        });
      }
      await clearRequirements(P);
    });
  });
});
