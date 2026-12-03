import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasPermission, type MemberRole } from "@/server/authz/permissions";
import { TEST_DB, USERS, asApp, attempt, count, hasTestDatabase, type Ctx } from "./test-db";

/**
 * Hour entries: privileges, RLS, the guard and the definer functions, lifecycle, learner access
 * and the lock order (Stage 6.7), against the real test database AS THE RESTRICTED APP ROLE.
 *
 * Own users / organizations only. Enrollments and entries are created through the app role;
 * changes to existing entries go through app.hours_edit / hours_withdraw / hours_review, the only
 * supported update path. Checks run in rolled-back transactions; races use committed data.
 */
describe.skipIf(!hasTestDatabase)("hour entries: RLS, rules and lock order (app role)", () => {
  let admin: pg.Client;
  let pool: pg.Pool;
  let today: string; // UTC date, from the database
  const addDays = (d: string, n: number) => {
    const x = new Date(`${d}T00:00:00Z`);
    x.setUTCDate(x.getUTCDate() + n);
    return x.toISOString().slice(0, 10);
  };

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({ id: randomUUID(), sub: `t67-${run}-${label}` });
  const STAFF = ["owner", "admin", "coordinator", "assessor"] as const;
  const S = Object.fromEntries(STAFF.map((r) => [r, mk(`a-${r}`)])) as Record<
    (typeof STAFF)[number],
    { id: string; sub: string }
  >;
  const L1 = mk("l1");
  const L2 = mk("l2");
  const LP = mk("lp"); // learner later promoted to assessor
  const LW = mk("lw"); // enrollment withdrawn after logging
  const LB = mk("lb"); // learner of organization B
  const B_COORD = mk("b-coord");
  const OUTSIDER = mk("outsider");
  const ALL = [...Object.values(S), L1, L2, LP, LW, LB, B_COORD, OUTSIDER];

  const A = { id: randomUUID(), slug: `t67-${run}-a` };
  const B = { id: randomUUID(), slug: `t67-${run}-b` };
  const PA = randomUUID();
  const PB = randomUUID();
  const C = { active: randomUUID(), planned: randomUUID(), b: randomUUID() };
  const E = {} as Record<"l1" | "l2" | "lp" | "lw" | "lb" | "l1Planned", string>;
  const H = {} as Record<"l1" | "l2" | "lp" | "lw" | "lb", string>;

  const inA = (u: { id: string }): Ctx => ({ userId: u.id, orgId: A.id });
  const coordA = inA(S.coordinator);
  const ownerA = inA(S.owner);

  const logSql = `INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date, minutes, description)
                  VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`;
  // Stage 10.2: hours_edit gained a category argument (NULL = keep the current one).
  const editSql =
    "SELECT app.hours_edit($1, $2, $3::date, $4::integer, $5::text, NULL::public.hour_category) AS id";
  const withdrawSql = "SELECT app.hours_withdraw($1, $2) AS id";
  const reviewSql = "SELECT app.hours_review($1, $2, $3::public.hour_entry_status, $4::text) AS id";

  async function commitAs<T>(ctx: Ctx, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [ctx.userId ?? "", ctx.orgId ?? ""],
      );
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  const enrol = (db: pg.PoolClient, orgId: string, cohortId: string, userId: string, by: string) =>
    db
      .query(
        `INSERT INTO enrollments (organization_id, cohort_id, user_id, enrolled_by_user_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [orgId, cohortId, userId, by],
      )
      .then((r) => r.rows[0].id as string);
  const log = (
    db: pg.PoolClient,
    orgId: string,
    enrollmentId: string,
    userId: string,
    date = today,
    minutes = 60,
  ) =>
    db
      .query(logSql, [orgId, enrollmentId, userId, date, minutes, "Shadowed a senior carer"])
      .then((r) => r.rows[0].id as string);

  async function newUser(label: string, orgId = A.id, role: MemberRole = "learner") {
    const u = mk(label);
    ALL.push(u);
    await admin.query("INSERT INTO users (id, cognito_sub, name) VALUES ($1, $2, 'T67')", [
      u.id,
      u.sub,
    ]);
    await admin.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)",
      [orgId, u.id, role],
    );
    return u;
  }
  async function newCohort(status = "active", start = -30, end = 30, orgId = A.id, programId = PA) {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        id,
        orgId,
        programId,
        `C ${randomUUID().slice(0, 8)}`,
        addDays(today, start),
        addDays(today, end),
        status === "completed" ? "active" : status,
      ],
    );
    // Stage 10.3: assessors review only as active trainers of the cohort - the fixture assessor
    // trains every cohort of A (tests/db/hours-review-permissions.test.ts covers the refusals).
    if (orgId === A.id && status !== "cancelled") {
      await admin.query(
        "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
        [orgId, id, S.assessor.id],
      );
    }
    if (status === "completed")
      await admin.query("UPDATE cohorts SET status = 'completed' WHERE id = $1", [id]);
    return id;
  }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    expect((await admin.query("SELECT current_database() AS d")).rows[0].d).toBe(
      "credentialtrack_test",
    );
    today = (await admin.query("SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS d")).rows[0].d;
    pool = new pg.Pool({ connectionString: TEST_DB.app, max: 10 });

    for (const u of ALL) {
      await admin.query("INSERT INTO users (id, cognito_sub, name) VALUES ($1, $2, 'T67')", [
        u.id,
        u.sub,
      ]);
    }
    for (const o of [A, B]) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T67 Org',$3)",
        [o.id, o.slug, S.owner.id],
      );
    }
    const member = (o: { id: string }, u: { id: string }, role: MemberRole) =>
      admin.query("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        u.id,
        role,
      ]);
    for (const r of STAFF) await member(A, S[r], r);
    for (const l of [L1, L2, LP, LW]) await member(A, l, "learner");
    await member(B, S.owner, "owner");
    await member(B, B_COORD, "coordinator");
    await member(B, LB, "learner");
    for (const [id, o] of [
      [PA, A],
      [PB, B],
    ] as const) {
      await admin.query(
        "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [id, o.id, `P ${run} ${id.slice(0, 4)}`, S.owner.id],
      );
    }
    C.active = await newCohort("active");
    C.planned = await newCohort("planned");
    C.b = await newCohort("active", -30, 30, B.id, PB);

    await commitAs(coordA, async (db) => {
      E.l1 = await enrol(db, A.id, C.active, L1.id, S.coordinator.id);
      E.l2 = await enrol(db, A.id, C.active, L2.id, S.coordinator.id);
      E.lp = await enrol(db, A.id, C.active, LP.id, S.coordinator.id);
      E.lw = await enrol(db, A.id, C.active, LW.id, S.coordinator.id);
      E.l1Planned = await enrol(db, A.id, C.planned, L1.id, S.coordinator.id);
    });
    await commitAs({ userId: B_COORD.id, orgId: B.id }, async (db) => {
      E.lb = await enrol(db, B.id, C.b, LB.id, B_COORD.id);
    });
    for (const [key, u] of [
      ["l1", L1],
      ["l2", L2],
      ["lp", LP],
      ["lw", LW],
    ] as const) {
      H[key] = await commitAs(inA(u), (db) => log(db, A.id, E[key], u.id));
    }
    H.lb = await commitAs({ userId: LB.id, orgId: B.id }, (db) => log(db, B.id, E.lb, LB.id));
    // LP becomes an assessor (enrollment stays active, 6.6); LW's enrollment is withdrawn.
    await admin.query(
      "UPDATE memberships SET role = 'assessor' WHERE organization_id = $1 AND user_id = $2",
      [A.id, LP.id],
    );
    // ...and trains the cohort (Stage 10.3), so it can review OTHER learners' entries there.
    await admin.query(
      "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
      [A.id, C.active, LP.id],
    );
    await commitAs(coordA, (db) =>
      db.query("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [E.lw]),
    );
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [ALL.map((u) => u.id)]);
    await admin.end();
    await pool.end();
  });

  // ------------------------------------------------------------------ privileges

  describe("privileges and definer functions", () => {
    const tablePrivileges = async (role: string, table: string) =>
      (
        await admin.query(
          `SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
            WHERE has_table_privilege($1, $2, p) ORDER BY p`,
          [role, `public.${table}`],
        )
      ).rows.map((r) => r.p);
    const updatableColumns = async (role: string, table: string) =>
      (
        await admin.query(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $2
              AND has_column_privilege($1, 'public.' || $2, column_name, 'UPDATE')
            ORDER BY column_name`,
          [role, table],
        )
      ).rows.map((r) => r.column_name);

    it("app role: SELECT + INSERT only - no UPDATE, no DELETE", async () => {
      expect(await tablePrivileges("credentialtrack_app", "hour_entries")).toEqual([
        "INSERT",
        "SELECT",
      ]);
      expect(await updatableColumns("credentialtrack_app", "hour_entries")).toEqual([]);
      await asApp(inA(L1), async (db) => {
        expect(
          (await attempt(db, "UPDATE hour_entries SET minutes = 1 WHERE id = $1", [H.l1]))?.code,
        ).toBe("42501");
        expect(
          (await attempt(db, "UPDATE hour_entries SET status = 'approved' WHERE id = $1", [H.l1]))
            ?.code,
        ).toBe("42501");
        expect((await attempt(db, "DELETE FROM hour_entries WHERE id = $1", [H.l1]))?.code).toBe(
          "42501",
        );
      });
    });

    it("helper role: only what the definer functions need", async () => {
      expect(await tablePrivileges("credentialtrack_rls", "hour_entries")).toEqual(["SELECT"]);
      expect(await updatableColumns("credentialtrack_rls", "hour_entries")).toEqual([
        "activity_date",
        "assigned_reviewer_user_id",
        "category",
        "description",
        "minutes",
        "review_note",
        "revocation_reason",
        "status",
      ]);
      expect(await updatableColumns("credentialtrack_rls", "cohorts")).toEqual(["status"]);
    });

    const DEFINERS = [
      "learner_can_view_hours",
      "learner_can_log_hours",
      "lock_for_hours",
      "hour_entries_guard",
      "hours_edit",
      "hours_withdraw",
      "hours_review",
    ];

    it("definer functions: owned by the helper role, fixed search_path, no PUBLIC EXECUTE", async () => {
      const { rows } = await admin.query(
        `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig, p.proacl::text AS acl
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname = ANY($1)`,
        [DEFINERS],
      );
      expect(rows.map((r) => r.proname).sort()).toEqual([...DEFINERS].sort());
      for (const r of rows) {
        expect(r).toMatchObject({ prosecdef: true, owner: "credentialtrack_rls" });
        expect(r.proconfig).toEqual(["search_path=pg_catalog"]);
        expect(r.acl).not.toMatch(/(^|[{,])=X/);
      }
    });

    it("EXECUTE: the app role can call the helpers and the three change functions - NOT lock_for_hours or the guard", async () => {
      const can = async (fn: string) =>
        (
          await admin.query(
            "SELECT has_function_privilege('credentialtrack_app', $1, 'EXECUTE') AS ok",
            [fn],
          )
        ).rows[0].ok as boolean;
      for (const fn of [
        "app.learner_can_view_hours(uuid, uuid)",
        "app.learner_can_log_hours(uuid, uuid)",
        "app.hours_edit(uuid, uuid, date, integer, text, public.hour_category)",
        "app.hours_withdraw(uuid, uuid)",
        "app.hours_review(uuid, uuid, public.hour_entry_status, text)",
      ]) {
        expect(await can(fn)).toBe(true);
      }
      expect(await can("app.lock_for_hours(uuid, uuid)")).toBe(false);
      expect(await can("app.hour_entries_guard()")).toBe(false);
      // And really calling it is refused.
      await asApp(inA(L1), async (db) => {
        expect(
          (await attempt(db, "SELECT * FROM app.lock_for_hours($1, $2)", [A.id, E.l1]))?.code,
        ).toBe("42501");
      });
    });

    it("no function ever changes cohorts or enrollments (the cohort grant is for locking only)", async () => {
      const { rows } = await admin.query(
        `SELECT p.proname, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname = ANY($1)`,
        [DEFINERS],
      );
      for (const r of rows) expect(r.prosrc).not.toMatch(/UPDATE\s+public\.(cohorts|enrollments)/i);
    });
  });

  // ------------------------------------------------------- RLS = permission matrix

  describe("database behavior matches permissions.ts", () => {
    const ROLES: MemberRole[] = ["owner", "admin", "coordinator", "assessor", "learner"];
    it.each(ROLES)("%s: view others / log / review", async (role) => {
      const me = role === "learner" ? L2 : S[role];
      await asApp(inA(me), async (db) => {
        expect(await count(db, "SELECT 1 FROM hour_entries WHERE id = $1", [H.l1])).toBe(
          hasPermission(role, "enrollments:view") ? 1 : 0,
        );
        // Log hours: only learners, only for their own enrollment.
        const own = role === "learner" ? E.l2 : E.l1;
        const logged = await attempt(db, logSql, [A.id, own, me.id, today, 30, "Log"]);
        if (hasPermission(role, "hours:submit-own")) expect(logged).toBeNull();
        else expect(logged?.code).toMatch(/^(42501|23514|23503)$/);
        // Review L1's entry.
        await db.query("SAVEPOINT s");
        const reviewed = (await db.query(reviewSql, [A.id, H.l1, "approved", null])).rows[0].id;
        await db.query("ROLLBACK TO SAVEPOINT s");
        expect(reviewed).toBe(hasPermission(role, "hours:approve") ? H.l1 : null);
      });
    });
  });

  // ------------------------------------------------------------------ fails closed

  describe("tenant isolation (fails closed)", () => {
    it.each<[string, Ctx]>([
      ["no context", {}],
      ["user without organization", { userId: S.owner.id }],
      ["member of B with A as context", { userId: B_COORD.id, orgId: A.id }],
      ["outsider", { userId: OUTSIDER.id, orgId: A.id }],
      ["Platform Admin (not a member)", { userId: USERS.pat.id, orgId: A.id }],
    ])("%s: sees nothing, logs nothing, reviews nothing", async (_label, ctx) => {
      await asApp(ctx, async (db) => {
        expect(
          await count(db, "SELECT 1 FROM hour_entries WHERE organization_id = $1", [A.id]),
        ).toBe(0);
        expect(
          await attempt(db, logSql, [A.id, E.l1, ctx.userId ?? L1.id, today, 30, "x"]),
        ).not.toBeNull();
        expect((await db.query(reviewSql, [A.id, H.l1, "approved", null])).rows[0].id).toBeNull();
      });
    });

    it("a suspended organization blocks staff and learners", async () => {
      await admin.query("BEGIN");
      try {
        await admin.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [A.id]);
        for (const u of [S.coordinator, L1]) {
          await admin.query(
            "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
            [u.id, A.id],
          );
          await admin.query("SET LOCAL ROLE credentialtrack_app");
          expect((await admin.query("SELECT 1 FROM hour_entries")).rowCount).toBe(0);
          expect(
            (await admin.query(reviewSql, [A.id, H.l2, "approved", null])).rows[0].id,
          ).toBeNull();
          await admin.query("RESET ROLE");
        }
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    it("the three-column foreign key ties organization, enrollment and learner together", async () => {
      // Guard disabled only inside this rolled-back transaction, to show the key itself.
      await admin.query("BEGIN");
      try {
        await admin.query("ALTER TABLE hour_entries DISABLE TRIGGER hour_entries_guard");
        const ins = (orgId: string, enrollmentId: string, learner: string) =>
          admin
            .query("SAVEPOINT s")
            .then(() => admin.query(logSql, [orgId, enrollmentId, learner, today, 30, "x"]))
            .then(
              () => null,
              async (e: { code: string }) => {
                await admin.query("ROLLBACK TO SAVEPOINT s");
                return e.code;
              },
            );
        expect(await ins(A.id, E.l1, L2.id)).toBe("23503"); // another learner's enrollment
        expect(await ins(B.id, E.l1, L1.id)).toBe("23503"); // enrollment of another organization
        expect(await ins(A.id, E.lb, LB.id)).toBe("23503"); // B's enrollment under A
        expect(await ins(A.id, E.l1, L1.id)).toBeNull(); // the matching combination
        // Self-review CHECK, independent of the guard and functions.
        const self = await admin
          .query(
            "UPDATE hour_entries SET status = 'approved', reviewed_at = now(), reviewed_by_user_id = learner_user_id WHERE id = $1",
            [H.l1],
          )
          .then(
            () => null,
            (e: { code: string; message: string }) => e,
          );
        expect(self?.code).toBe("23514");
        expect(self?.message).toMatch(/hour_entries_no_self_review/);
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    it("through the app path, other organizations' or other learners' enrollments are refused", async () => {
      await asApp(inA(L1), async (db) => {
        expect(await attempt(db, logSql, [A.id, E.l2, L1.id, today, 30, "x"])).not.toBeNull(); // L2's
        expect(await attempt(db, logSql, [A.id, E.l2, L2.id, today, 30, "x"])).not.toBeNull(); // as L2
        expect(await attempt(db, logSql, [A.id, E.lb, L1.id, today, 30, "x"])).not.toBeNull(); // B's
        expect((await db.query(editSql, [A.id, H.l2, null, 1, null])).rows[0].id).toBeNull();
        expect((await db.query(editSql, [B.id, H.lb, null, 1, null])).rows[0].id).toBeNull();
        expect((await db.query(withdrawSql, [A.id, H.l2])).rows[0].id).toBeNull();
      });
    });
  });

  // ----------------------------------------------------------- self-review

  it("nobody can review their own hours - including a learner promoted to assessor", async () => {
    await asApp(inA(LP), async (db) => {
      expect(hasPermission("assessor", "hours:approve")).toBe(true);
      for (const decision of ["approved", "rejected"]) {
        const error = await attempt(db, reviewSql, [A.id, H.lp, decision, "note"]);
        expect(error?.code).toBe("42501");
        expect(error?.message).toBe("You cannot review your own hours");
      }
      // ...but can review someone else's.
      expect((await db.query(reviewSql, [A.id, H.l1, "approved", null])).rows[0].id).toBe(H.l1);
    });
  });

  // ----------------------------------------------------------------- lifecycle

  describe("lifecycle", () => {
    it("approve (note optional) and reject (note required); reviewer and time set by the database", async () => {
      await asApp(coordA, async (db) => {
        await db.query(reviewSql, [A.id, H.l1, "approved", null]);
        const { rows } = await db.query(
          "SELECT status, reviewed_by_user_id, reviewed_at, review_note FROM hour_entries WHERE id = $1",
          [H.l1],
        );
        expect(rows[0]).toMatchObject({
          status: "approved",
          reviewed_by_user_id: S.coordinator.id,
          review_note: null,
        });
        expect(rows[0].reviewed_at).not.toBeNull();
        for (const note of [null, "", "   "]) {
          expect((await attempt(db, reviewSql, [A.id, H.l2, "rejected", note]))?.message).toBe(
            "A reason is required to reject hours",
          );
        }
        await db.query(reviewSql, [A.id, H.l2, "rejected", "  Wrong date  "]);
        expect(
          (await db.query("SELECT review_note FROM hour_entries WHERE id = $1", [H.l2])).rows[0]
            .review_note,
        ).toBe("Wrong date");
        expect((await attempt(db, reviewSql, [A.id, H.l2, "withdrawn", null]))?.message).toBe(
          "A review must approve or reject",
        );
      });
    });

    it("final entries are frozen for everyone", async () => {
      await asApp(coordA, async (db) => {
        await db.query(reviewSql, [A.id, H.l1, "approved", null]);
        expect((await attempt(db, reviewSql, [A.id, H.l1, "rejected", "x"]))?.message).toBe(
          "Only submitted hour entries can be changed",
        );
        await db.query("SELECT set_config('app.user_id', $1, true)", [L1.id]);
        expect((await attempt(db, editSql, [A.id, H.l1, null, 30, null]))?.message).toBe(
          "Only submitted hour entries can be changed",
        );
        expect((await attempt(db, withdrawSql, [A.id, H.l1]))?.message).toBe(
          "Only submitted hour entries can be changed",
        );
      });
    });

    it("learner edits and withdraws their own submitted entry; audit has no description", async () => {
      await asApp(inA(L2), async (db) => {
        expect((await db.query(editSql, [A.id, H.l2, null, 90, "New text"])).rows[0].id).toBe(H.l2);
        await db.query("SELECT set_config('app.user_id', $1, true)", [S.owner.id]); // owners read audit
        const audit = await db.query(
          "SELECT details FROM audit_events WHERE action = 'hours.updated' AND target_id = $1",
          [H.l2],
        );
        expect(audit.rows[0].details).toEqual({
          entryId: H.l2,
          enrollmentId: E.l2,
          learnerUserId: L2.id,
          minutes: 90,
          category: "other",
          fields: ["minutes", "description"],
        });
        expect(JSON.stringify(audit.rows)).not.toContain("New text");
        await db.query("SELECT set_config('app.user_id', $1, true)", [L2.id]);
        expect((await db.query(withdrawSql, [A.id, H.l2])).rows[0].id).toBe(H.l2);
        const { rows } = await db.query(
          "SELECT status, withdrawn_at FROM hour_entries WHERE id = $1",
          [H.l2],
        );
        expect(rows[0].status).toBe("withdrawn");
        expect(rows[0].withdrawn_at).not.toBeNull();
        await db.query("SELECT set_config('app.user_id', $1, true)", [S.coordinator.id]);
        expect((await attempt(db, reviewSql, [A.id, H.l2, "approved", null]))?.message).toBe(
          "Only submitted hour entries can be changed",
        );
      });
    });

    it("staff cannot use the learner functions on someone else's entry", async () => {
      await asApp(coordA, async (db) => {
        expect((await db.query(editSql, [A.id, H.l1, null, 1, null])).rows[0].id).toBeNull();
        expect((await db.query(withdrawSql, [A.id, H.l1])).rows[0].id).toBeNull();
      });
    });

    it.each([
      ["status 'approved'", "status", "'approved'"],
      ["reviewed_at", "reviewed_at", "now()"],
      ["reviewed_by_user_id", "reviewed_by_user_id", "learner_user_id"],
      ["a review note", "review_note", "'x'"],
      ["withdrawn_at", "withdrawn_at", "now()"],
    ])("a new entry cannot start with %s", async (_label, column, value) => {
      await asApp(inA(L1), async (db) => {
        const error = await attempt(
          db,
          `INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date, minutes, description, ${column})
           SELECT $1, $2, $3, $4, 30, 'x', ${value === "learner_user_id" ? "$3::uuid" : value}`,
          [A.id, E.l1, L1.id, today],
        );
        expect(error?.code).toBe("23514");
      });
    });

    it("a forged created_at is replaced by the database's own time", async () => {
      await asApp(inA(L1), async (db) => {
        const { rows } = await db.query(
          `INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date, minutes, description, created_at)
           VALUES ($1, $2, $3, $4, 30, 'x', '1999-01-01') RETURNING created_at`,
          [A.id, E.l1, L1.id, today],
        );
        expect(new Date(rows[0].created_at).getFullYear()).toBeGreaterThan(1999);
      });
    });

    it.each([
      [0, "hour_entries_minutes_range"],
      [721, "hour_entries_minutes_range"],
    ])("minutes %i are refused", async (minutes, constraint) => {
      await asApp(inA(L1), async (db) => {
        const error = await attempt(db, logSql, [A.id, E.l1, L1.id, today, minutes, "x"]);
        expect(error?.message).toMatch(constraint);
      });
    });
  });

  // ------------------------------------------------------------- logging rules

  describe("when hours can be logged", () => {
    it("only for active enrollments in active cohorts", async () => {
      await asApp(inA(L1), async (db) => {
        expect(
          (await attempt(db, logSql, [A.id, E.l1Planned, L1.id, today, 30, "x"]))?.code,
        ).toMatch(/^(42501|23514)$/);
      });
      await asApp(inA(LW), async (db) => {
        expect((await attempt(db, logSql, [A.id, E.lw, LW.id, today, 30, "x"]))?.code).toMatch(
          /^(42501|23514)$/,
        );
      });
      // Completed cohort.
      const u = await newUser("done-cohort");
      const cohortId = await newCohort("active");
      const enrollmentId = await commitAs(coordA, (db) =>
        enrol(db, A.id, cohortId, u.id, S.coordinator.id),
      );
      await admin.query("UPDATE cohorts SET status = 'completed' WHERE id = $1", [cohortId]);
      await asApp(inA(u), async (db) => {
        expect(
          (await attempt(db, logSql, [A.id, enrollmentId, u.id, today, 30, "x"]))?.code,
        ).toMatch(/^(42501|23514)$/);
      });
    });

    it("activity date: within the cohort dates and at most one day ahead of today (UTC)", async () => {
      const u = await newUser("dates");
      const cohortId = await newCohort("active", -10, 30);
      const ended = await newCohort("active", -40, -5); // still active, but its end date has passed
      const [e1, e2] = await commitAs(coordA, async (db) => [
        await enrol(db, A.id, cohortId, u.id, S.coordinator.id),
        await enrol(db, A.id, ended, u.id, S.coordinator.id),
      ]);
      await asApp(inA(u), async (db) => {
        const tryDate = (enrollmentId: string, date: string) =>
          attempt(db, logSql, [A.id, enrollmentId, u.id, date, 30, "x"]);
        const bad = "The activity date must be within the cohort dates and not in the future";
        expect((await tryDate(e1, addDays(today, -11)))?.message).toBe(bad); // before start
        expect(await tryDate(e1, addDays(today, -10))).toBeNull(); // start
        expect(await tryDate(e1, addDays(today, 1))).toBeNull(); // tomorrow (time zones)
        expect((await tryDate(e1, addDays(today, 2)))?.message).toBe(bad); // too far ahead
        expect(await tryDate(e2, addDays(today, -5))).toBeNull(); // end date
        expect((await tryDate(e2, today))?.message).toBe(bad); // after the end
      });
    });
  });

  // ------------------------------------------ withdrawal, removal and re-invitation

  describe("learner access after enrollment withdrawal, removal and re-invitation", () => {
    it("a withdrawn enrollment's entries: read-only for the learner, still reviewable by staff", async () => {
      await asApp(inA(LW), async (db) => {
        expect(await count(db, "SELECT 1 FROM hour_entries WHERE id = $1", [H.lw])).toBe(1);
        const notActive = "Hours can only be logged for active enrollments in active cohorts";
        expect((await attempt(db, editSql, [A.id, H.lw, null, 10, null]))?.message).toBe(notActive);
        expect((await attempt(db, withdrawSql, [A.id, H.lw]))?.message).toBe(notActive);
      });
      await asApp(coordA, async (db) => {
        expect((await db.query(reviewSql, [A.id, H.lw, "approved", null])).rows[0].id).toBe(H.lw);
      });
    });

    it("removed, then invited back: staff keep the entries; the learner never sees the old ones again", async () => {
      const u = await newUser("returning");
      const cohortId = await newCohort("active");
      const oldEnrollment = await commitAs(coordA, (db) =>
        enrol(db, A.id, cohortId, u.id, S.coordinator.id),
      );
      const oldEntry = await commitAs(inA(u), (db) => log(db, A.id, oldEnrollment, u.id));
      await commitAs(ownerA, (db) =>
        db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          u.id,
        ]),
      );
      await asApp(coordA, async (db) => {
        expect(
          await count(db, "SELECT 1 FROM hour_entries WHERE id = $1 AND status = 'submitted'", [
            oldEntry,
          ]),
        ).toBe(1);
      });
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
        [A.id, u.id],
      );
      const newEnrollment = await commitAs(coordA, (db) =>
        enrol(db, A.id, cohortId, u.id, S.coordinator.id),
      );
      const newEntry = await commitAs(inA(u), (db) => log(db, A.id, newEnrollment, u.id));
      await asApp(inA(u), async (db) => {
        const ids = (await db.query("SELECT id FROM hour_entries")).rows.map((r) => r.id);
        expect(ids).toEqual([newEntry]); // not the old one
        expect((await db.query(editSql, [A.id, oldEntry, null, 5, null])).rows[0].id).toBeNull();
        expect(
          (await db.query("SELECT app.learner_can_view_hours($1, $2) AS ok", [A.id, oldEnrollment]))
            .rows[0].ok,
        ).toBe(false);
      });
    });
  });

  // --------------------------------------------------------------------- races

  describe("races and lock order (two real connections)", () => {
    async function open(ctx: Ctx) {
      const client = await pool.connect();
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [ctx.userId ?? "", ctx.orgId ?? ""],
      );
      return client;
    }
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const pending = <T>(p: Promise<T>) => {
      const state = { settled: false };
      const result = p.then(
        (v) => ({ ok: true as const, v }),
        (e: { message: string; code?: string }) => ({ ok: false as const, e }),
      );
      void result.finally(() => (state.settled = true));
      return { state, result };
    };
    let deadlocksBefore = 0;
    const deadlocks = async () =>
      Number(
        (
          await admin.query(
            "SELECT deadlocks FROM pg_stat_database WHERE datname = 'credentialtrack_test'",
          )
        ).rows[0].deadlocks,
      );

    /** A fresh learner with an active enrollment (and optionally one submitted entry). */
    async function fresh(withEntry = true) {
      const u = await newUser(`race-${randomUUID().slice(0, 6)}`);
      const cohortId = await newCohort("active");
      const enrollmentId = await commitAs(coordA, (db) =>
        enrol(db, A.id, cohortId, u.id, S.coordinator.id),
      );
      const entryId = withEntry
        ? await commitAs(inA(u), (db) => log(db, A.id, enrollmentId, u.id))
        : "";
      return { u, cohortId, enrollmentId, entryId };
    }

    type Step = (db: pg.PoolClient) => Promise<unknown>;
    /** First runs and stays uncommitted; second must WAIT, then finishes after first commits. */
    async function race(firstCtx: Ctx, first: Step, secondCtx: Ctx, second: Step) {
      const a = await open(firstCtx);
      const b = await open(secondCtx);
      try {
        await first(a);
        const p = pending(second(b));
        await wait(300);
        expect(p.state.settled).toBe(false);
        await a.query("COMMIT");
        const outcome = await p.result;
        if (outcome.ok) await b.query("COMMIT");
        else expect(outcome.e.code).not.toBe("40P01"); // never a deadlock
        return outcome;
      } finally {
        await a.query("ROLLBACK").catch(() => {});
        await b.query("ROLLBACK").catch(() => {});
        a.release();
        b.release();
      }
    }
    const status = async (table: string, id: string) =>
      (await admin.query(`SELECT status FROM ${table} WHERE id = $1`, [id])).rows[0]
        .status as string;
    const NOT_ACTIVE = "Hours can only be logged for active enrollments in active cohorts";
    const NOT_SUBMITTED = "Only submitted hour entries can be changed";

    beforeAll(async () => {
      deadlocksBefore = await deadlocks();
    });

    it("1a log hours, then withdraw the enrollment: the withdrawal waits, both succeed", async () => {
      const f = await fresh(false);
      let entry = "";
      const out = await race(
        inA(f.u),
        async (db) => (entry = await log(db, A.id, f.enrollmentId, f.u.id)),
        coordA,
        (db) =>
          db.query("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [f.enrollmentId]),
      );
      expect(out.ok).toBe(true);
      expect(await status("hour_entries", entry)).toBe("submitted");
      expect(await status("enrollments", f.enrollmentId)).toBe("withdrawn");
    });

    it("1b withdraw the enrollment, then log hours: logging waits and is refused", async () => {
      const f = await fresh(false);
      const out = await race(
        coordA,
        (db) =>
          db.query("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [f.enrollmentId]),
        inA(f.u),
        (db) => log(db, A.id, f.enrollmentId, f.u.id),
      );
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.e.message).toBe(NOT_ACTIVE);
    });

    it("2a log hours, then remove the member: removal waits; entry kept, enrollment withdrawn", async () => {
      const f = await fresh(false);
      let entry = "";
      const out = await race(
        inA(f.u),
        async (db) => (entry = await log(db, A.id, f.enrollmentId, f.u.id)),
        ownerA,
        (db) =>
          db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
            A.id,
            f.u.id,
          ]),
      );
      expect(out.ok).toBe(true);
      expect(await status("hour_entries", entry)).toBe("submitted");
      expect(await status("enrollments", f.enrollmentId)).toBe("withdrawn");
    });

    it("2b remove the member, then log hours: logging waits and is refused", async () => {
      const f = await fresh(false);
      const out = await race(
        ownerA,
        (db) =>
          db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
            A.id,
            f.u.id,
          ]),
        inA(f.u),
        (db) => log(db, A.id, f.enrollmentId, f.u.id),
      );
      expect(out.ok).toBe(false);
      if (!out.ok)
        expect([
          NOT_ACTIVE,
          'new row violates row-level security policy for table "hour_entries"',
        ]).toContain(out.e.message);
    });

    it.each(["cancelled", "completed"])(
      "3a/4a log hours, then cohort %s: the cohort change waits; entry kept",
      async (to) => {
        const f = await fresh(false);
        let entry = "";
        const out = await race(
          inA(f.u),
          async (db) => (entry = await log(db, A.id, f.enrollmentId, f.u.id)),
          inA(S.admin),
          (db) => db.query("UPDATE cohorts SET status = $2 WHERE id = $1", [f.cohortId, to]),
        );
        expect(out.ok).toBe(true);
        expect(await status("hour_entries", entry)).toBe("submitted");
        expect(await status("enrollments", f.enrollmentId)).toBe(
          to === "cancelled" ? "withdrawn" : "active",
        );
      },
    );

    it.each(["cancelled", "completed"])(
      "3b/4b cohort %s, then log hours: logging waits at the cohort and is refused",
      async (to) => {
        const f = await fresh(false);
        const out = await race(
          inA(S.admin),
          (db) => db.query("UPDATE cohorts SET status = $2 WHERE id = $1", [f.cohortId, to]),
          inA(f.u),
          (db) => log(db, A.id, f.enrollmentId, f.u.id),
        );
        expect(out.ok).toBe(false);
        if (!out.ok) expect(out.e.message).toBe(NOT_ACTIVE);
      },
    );

    it("5a/5b learner edit vs cancelling the cohort, both orders", async () => {
      const f = await fresh();
      const editFirst = await race(
        inA(f.u),
        (db) => db.query(editSql, [A.id, f.entryId, null, 45, null]),
        inA(S.admin),
        (db) => db.query("UPDATE cohorts SET status = 'cancelled' WHERE id = $1", [f.cohortId]),
      );
      expect(editFirst.ok).toBe(true);
      const g = await fresh();
      const cancelFirst = await race(
        inA(S.admin),
        (db) => db.query("UPDATE cohorts SET status = 'cancelled' WHERE id = $1", [g.cohortId]),
        inA(g.u),
        (db) => db.query(editSql, [A.id, g.entryId, null, 45, null]),
      );
      expect(cancelFirst.ok).toBe(false);
      if (!cancelFirst.ok) expect(cancelFirst.e.message).toBe(NOT_ACTIVE);
    });

    it("6a/6b learner edit vs withdrawing the enrollment, both orders", async () => {
      const f = await fresh();
      const editFirst = await race(
        inA(f.u),
        (db) => db.query(editSql, [A.id, f.entryId, null, 45, null]),
        coordA,
        (db) =>
          db.query("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [f.enrollmentId]),
      );
      expect(editFirst.ok).toBe(true);
      const g = await fresh();
      const withdrawFirst = await race(
        coordA,
        (db) =>
          db.query("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [g.enrollmentId]),
        inA(g.u),
        (db) => db.query(editSql, [A.id, g.entryId, null, 45, null]),
      );
      expect(withdrawFirst.ok).toBe(false);
      if (!withdrawFirst.ok) expect(withdrawFirst.e.message).toBe(NOT_ACTIVE);
    });

    it("7a learner edit first, then staff approve: approval waits and SUCCEEDS on the edited values", async () => {
      const f = await fresh();
      const out = await race(
        inA(f.u),
        (db) => db.query(editSql, [A.id, f.entryId, null, 45, null]),
        coordA,
        (db) => db.query(reviewSql, [A.id, f.entryId, "approved", null]),
      );
      expect(out.ok).toBe(true);
      const { rows } = await admin.query("SELECT status, minutes FROM hour_entries WHERE id = $1", [
        f.entryId,
      ]);
      expect(rows[0]).toEqual({ status: "approved", minutes: 45 });
    });

    it("7b staff approve first, then learner edit: the edit waits and is refused; original values kept", async () => {
      const f = await fresh();
      const out = await race(
        coordA,
        (db) => db.query(reviewSql, [A.id, f.entryId, "approved", null]),
        inA(f.u),
        (db) => db.query(editSql, [A.id, f.entryId, null, 45, null]),
      );
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.e.message).toBe(NOT_SUBMITTED);
      const { rows } = await admin.query("SELECT status, minutes FROM hour_entries WHERE id = $1", [
        f.entryId,
      ]);
      expect(rows[0]).toEqual({ status: "approved", minutes: 60 });
    });

    it("8a learner withdraws first, then staff approve: approval waits and is refused", async () => {
      const f = await fresh();
      const out = await race(
        inA(f.u),
        (db) => db.query(withdrawSql, [A.id, f.entryId]),
        coordA,
        (db) => db.query(reviewSql, [A.id, f.entryId, "approved", null]),
      );
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.e.message).toBe(NOT_SUBMITTED);
      expect(await status("hour_entries", f.entryId)).toBe("withdrawn");
    });

    it("8b staff approve first, then learner withdraws: the withdrawal waits and is refused", async () => {
      const f = await fresh();
      const out = await race(
        coordA,
        (db) => db.query(reviewSql, [A.id, f.entryId, "approved", null]),
        inA(f.u),
        (db) => db.query(withdrawSql, [A.id, f.entryId]),
      );
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.e.message).toBe(NOT_SUBMITTED);
      expect(await status("hour_entries", f.entryId)).toBe("approved");
    });

    it("9 two reviewers: the second waits and is refused; exactly one review event", async () => {
      const f = await fresh();
      const out = await race(
        coordA,
        (db) => db.query(reviewSql, [A.id, f.entryId, "approved", null]),
        inA(S.assessor),
        (db) => db.query(reviewSql, [A.id, f.entryId, "rejected", "No"]),
      );
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.e.message).toBe(NOT_SUBMITTED);
      const events = await admin.query(
        "SELECT action FROM audit_events WHERE target_id = $1 AND action IN ('hours.approved','hours.rejected')",
        [f.entryId],
      );
      expect(events.rows).toEqual([{ action: "hours.approved" }]);
    });

    it("lock order: while hours_edit waits for the entry, it already holds the cohort and enrollment locks", async () => {
      const f = await fresh();
      const reviewer = await open(coordA);
      const learner = await open(inA(f.u));
      try {
        await reviewer.query(reviewSql, [A.id, f.entryId, "approved", null]); // holds the entry lock
        const editing = pending(learner.query(editSql, [A.id, f.entryId, null, 45, null]));
        await wait(300);
        expect(editing.state.settled).toBe(false);
        const nowait = async (table: string, id: string) =>
          admin
            .query("SAVEPOINT nw")
            .then(() => admin.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE NOWAIT`, [id]))
            .then(
              async () => {
                await admin.query("ROLLBACK TO SAVEPOINT nw");
                return "free";
              },
              async (e: { code: string }) => {
                await admin.query("ROLLBACK TO SAVEPOINT nw");
                return e.code;
              },
            );
        await admin.query("BEGIN");
        try {
          expect(await nowait("cohorts", f.cohortId)).toBe("55P03"); // held by the learner (taken first)
          expect(await nowait("enrollments", f.enrollmentId)).toBe("55P03"); // held by the learner
          expect(await nowait("hour_entries", f.entryId)).toBe("55P03"); // held by the reviewer
        } finally {
          await admin.query("ROLLBACK");
        }
        await reviewer.query("COMMIT");
        const outcome = await editing.result;
        expect(outcome.ok).toBe(false);
      } finally {
        await reviewer.query("ROLLBACK").catch(() => {});
        await learner.query("ROLLBACK").catch(() => {});
        reviewer.release();
        learner.release();
      }
    });

    it("lock order: logging hours waits at the COHORT before it locks the enrollment", async () => {
      const f = await fresh(false);
      const staff = await open(inA(S.admin));
      const learner = await open(inA(f.u));
      try {
        // Staff hold the cohort row (an uncommitted edit).
        await staff.query("UPDATE cohorts SET name = name || ' ' WHERE id = $1", [f.cohortId]);
        const logging = pending(log(learner, A.id, f.enrollmentId, f.u.id));
        await wait(300);
        expect(logging.state.settled).toBe(false); // waiting at the cohort...
        await admin.query("BEGIN");
        try {
          // ...and has NOT locked the enrollment yet (it would if the order were reversed).
          const { rowCount } = await admin.query(
            "SELECT 1 FROM enrollments WHERE id = $1 FOR UPDATE NOWAIT",
            [f.enrollmentId],
          );
          expect(rowCount).toBe(1);
        } finally {
          await admin.query("ROLLBACK");
        }
        await staff.query("COMMIT");
        const outcome = await logging.result;
        expect(outcome.ok).toBe(true);
        await learner.query("COMMIT");
      } finally {
        await staff.query("ROLLBACK").catch(() => {});
        await learner.query("ROLLBACK").catch(() => {});
        staff.release();
        learner.release();
      }
    });

    it("stress: 20 rounds of everything at once - no deadlock, only known outcomes", async () => {
      const KNOWN = new Set([
        NOT_ACTIVE,
        NOT_SUBMITTED,
        "The activity date must be within the cohort dates and not in the future",
        'new row violates row-level security policy for table "hour_entries"',
        // Stage 6.6 refusals between the concurrent enrollment/cohort operations themselves
        // (e.g. staff withdraw an enrollment that the member removal already withdrew).
        "Completed or withdrawn enrollments cannot be changed",
        "Completed or cancelled cohorts cannot be changed",
      ]);
      for (let round = 0; round < 20; round++) {
        const f = await fresh();
        const ops = [
          commitAs(inA(f.u), (db) => log(db, A.id, f.enrollmentId, f.u.id)),
          commitAs(inA(f.u), (db) => db.query(editSql, [A.id, f.entryId, null, 30, null])),
          commitAs(coordA, (db) => db.query(reviewSql, [A.id, f.entryId, "approved", null])),
          commitAs(inA(f.u), (db) => db.query(withdrawSql, [A.id, f.entryId])),
          commitAs(coordA, (db) =>
            db.query("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [f.enrollmentId]),
          ),
          commitAs(inA(S.admin), (db) =>
            db.query("UPDATE cohorts SET status = 'cancelled' WHERE id = $1", [f.cohortId]),
          ),
          commitAs(ownerA, (db) =>
            db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
              A.id,
              f.u.id,
            ]),
          ),
        ];
        const results = await Promise.allSettled(ops);
        for (const r of results) {
          if (r.status === "rejected") {
            const e = r.reason as { code?: string; message: string };
            expect(e.code).not.toBe("40P01");
            expect([...KNOWN]).toContain(e.message);
          }
        }
        // Data stays consistent.
        const bad = await admin.query(
          `SELECT h.id FROM hour_entries h JOIN enrollments e
             ON e.organization_id = h.organization_id AND e.id = h.enrollment_id
            WHERE h.enrollment_id = $1 AND (e.user_id <> h.learner_user_id
                  OR h.reviewed_by_user_id = h.learner_user_id)`,
          [f.enrollmentId],
        );
        expect(bad.rowCount).toBe(0);
      }
    });

    it("no deadlock was recorded by PostgreSQL during the race suite", async () => {
      await wait(1500); // statistics are flushed asynchronously
      expect(await deadlocks()).toBe(deadlocksBefore);
    });
  });

  // ---------------------------------------------------------- organization deletion

  it("deleting an organization removes its hour entries along the single cascade path", async () => {
    await admin.query("BEGIN");
    try {
      await admin.query("DELETE FROM organizations WHERE id = $1", [A.id]);
      expect(
        (await admin.query("SELECT 1 FROM hour_entries WHERE organization_id = $1", [A.id]))
          .rowCount,
      ).toBe(0);
      expect(
        (await admin.query("SELECT 1 FROM audit_events WHERE organization_id = $1", [A.id]))
          .rowCount,
      ).toBe(0);
      expect((await admin.query("SELECT 1 FROM hour_entries WHERE id = $1", [H.lb])).rowCount).toBe(
        1,
      ); // B untouched
    } finally {
      await admin.query("ROLLBACK");
    }
  });
});
