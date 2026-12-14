import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasPermission, type MemberRole } from "@/server/authz/permissions";
import { TEST_DB, USERS, asApp, attempt, count, hasTestDatabase, type Ctx } from "./test-db";

/**
 * Enrollments: privileges, RLS, guard, automatic withdrawals, definer-function security and
 * races (Stage 6.6), against the real test database AS THE RESTRICTED APP ROLE.
 *
 * Own users / organizations only. Enrollment fixtures are created through the app role (the
 * guard only accepts enrollments from a verified enrollment manager). Permission checks run in
 * rolled-back transactions; scenarios that need commits use their own data.
 */
describe.skipIf(!hasTestDatabase)("enrollments: RLS, rules and automation (app role)", () => {
  let admin: pg.Client;
  let pool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({ id: randomUUID(), sub: `t66-${run}-${label}` });
  const STAFF_ROLES = ["owner", "admin", "coordinator", "assessor"] as const;
  const S_USERS = Object.fromEntries(STAFF_ROLES.map((r) => [r, mk(`a-${r}`)])) as Record<
    (typeof STAFF_ROLES)[number],
    { id: string; sub: string }
  >;
  const L1 = mk("l1"); // learner of A: active + completed enrollments
  const L2 = mk("l2"); // learner of A: withdrawn in one cohort, active in another
  const L3 = mk("l3"); // learner of A, never enrolled (for enrolling tests)
  const LB = mk("lb"); // learner of A AND B
  const LDIS = mk("ldis"); // learner of A, membership disabled after enrolling
  const B_COORD = mk("b-coord");
  const OUTSIDER = mk("outsider");
  const ALL = [...Object.values(S_USERS), L1, L2, L3, LB, LDIS, B_COORD, OUTSIDER];

  const org = (label: string) => ({ id: randomUUID(), slug: `t66-${run}-${label}` });
  const A = org("a");
  const B = org("b");

  const P = { a: randomUUID(), archived: randomUUID(), b: randomUUID() };
  const C = {
    open: randomUUID(), // planned
    active: randomUUID(), // active
    done: randomUUID(), // completed (after enrolling)
    cancelled: randomUUID(),
    archivedProgram: randomUUID(), // planned, program archived
    b: randomUUID(),
  };
  const E = {} as Record<
    "l1Active" | "l1Completed" | "l2Withdrawn" | "l2InDone" | "lbA" | "lbB" | "dis",
    string
  >;

  const inA = (u: { id: string }): Ctx => ({ userId: u.id, orgId: A.id });
  const coordA = inA(S_USERS.coordinator);
  const ownerA = inA(S_USERS.owner);

  /** A COMMITTED transaction as the app role with the given context. */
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

  const enrolSql = `INSERT INTO enrollments (organization_id, cohort_id, user_id, enrolled_by_user_id)
                    VALUES ($1, $2, $3, $4) RETURNING id`;
  const enrol = (db: pg.PoolClient, orgId: string, cohortId: string, userId: string, by: string) =>
    db.query(enrolSql, [orgId, cohortId, userId, by]).then((r) => r.rows[0].id as string);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    expect((await admin.query("SELECT current_database() AS d")).rows[0].d).toBe(
      "credentialtrack_test",
    );
    pool = new pg.Pool({ connectionString: TEST_DB.app, max: 6 });

    for (const u of ALL) {
      await admin.query("INSERT INTO users (id, cognito_sub, name) VALUES ($1, $2, 'T66')", [
        u.id,
        u.sub,
      ]);
    }
    for (const o of [A, B]) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1, $2, 'T66 Org', $3)",
        [o.id, o.slug, S_USERS.owner.id],
      );
    }
    const member = (o: { id: string }, u: { id: string }, role: MemberRole) =>
      admin.query("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        u.id,
        role,
      ]);
    for (const r of STAFF_ROLES) await member(A, S_USERS[r], r);
    for (const l of [L1, L2, L3, LB, LDIS]) await member(A, l, "learner");
    await member(B, S_USERS.owner, "owner");
    await member(B, B_COORD, "coordinator");
    await member(B, LB, "learner");

    const program = (id: string, o: { id: string }, name: string) =>
      admin.query(
        "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [id, o.id, name, S_USERS.owner.id],
      );
    await program(P.a, A, "Aged Care");
    await program(P.archived, A, "Retired Program");
    await program(P.b, B, "B Program");
    const cohort = (
      id: string,
      o: { id: string },
      programId: string,
      name: string,
      status = "planned",
    ) =>
      admin.query(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,$4,'2027-01-01','2027-06-30',$5)`,
        [id, o.id, programId, name, status],
      );
    await cohort(C.open, A, P.a, "Open");
    await cohort(C.active, A, P.a, "Active", "active");
    await cohort(C.done, A, P.a, "Done", "active");
    await cohort(C.cancelled, A, P.a, "Cancelled");
    await cohort(C.archivedProgram, A, P.archived, "Under archived");
    await cohort(C.b, B, P.b, "B cohort", "active");

    // Enrollments, through the app role as real enrollment managers.
    await commitAs(coordA, async (db) => {
      const by = S_USERS.coordinator.id;
      E.l1Active = await enrol(db, A.id, C.active, L1.id, by);
      E.l1Completed = await enrol(db, A.id, C.open, L1.id, by);
      await db.query("UPDATE enrollments SET status = 'completed' WHERE id = $1", [E.l1Completed]);
      E.l2Withdrawn = await enrol(db, A.id, C.active, L2.id, by);
      await db.query("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [E.l2Withdrawn]);
      E.l2InDone = await enrol(db, A.id, C.done, L2.id, by);
      E.lbA = await enrol(db, A.id, C.active, LB.id, by);
      E.dis = await enrol(db, A.id, C.active, LDIS.id, by);
    });
    await commitAs({ userId: B_COORD.id, orgId: B.id }, async (db) => {
      E.lbB = await enrol(db, B.id, C.b, LB.id, B_COORD.id);
    });
    await admin.query("UPDATE cohorts SET status = 'completed' WHERE id = $1", [C.done]);
    await admin.query("UPDATE cohorts SET status = 'cancelled' WHERE id = $1", [C.cancelled]);
    await admin.query("UPDATE programs SET status = 'archived' WHERE id = $1", [P.archived]);
    await admin.query(
      "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
      [A.id, LDIS.id],
    );
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    // Enrollments keep users (no cascade); they are gone with their organizations now.
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [ALL.map((u) => u.id)]);
    await admin.end();
    await pool.end();
  });

  // ------------------------------------------------------------------ privileges

  describe("privileges", () => {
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

    it("app role: SELECT + INSERT, UPDATE only status and withdrawal_note, no DELETE", async () => {
      expect(await tablePrivileges("credentialtrack_app", "enrollments")).toEqual([
        "INSERT",
        "SELECT",
      ]);
      expect(await updatableColumns("credentialtrack_app", "enrollments")).toEqual([
        "status",
        "withdrawal_note",
      ]);
    });

    it("helper role: only what the definer functions need", async () => {
      // Stage 13 (0048): INSERT so app.integration_enroll_core can enroll through the normal
      // guard trigger, unique index and FKs (tests/db/integration-roles.test.ts, 22g).
      expect(await tablePrivileges("credentialtrack_rls", "enrollments")).toEqual([
        "INSERT",
        "SELECT",
      ]);
      expect(await updatableColumns("credentialtrack_rls", "enrollments")).toEqual([
        "status",
        "withdrawal_reason",
      ]);
      expect(await tablePrivileges("credentialtrack_rls", "cohorts")).toEqual(["SELECT"]);
      // Stage 6.7: UPDATE (status) only so app.lock_for_hours can lock cohort rows FOR SHARE
      // (no function updates cohorts; tests/db/hours-rls.test.ts checks).
      expect(await updatableColumns("credentialtrack_rls", "cohorts")).toEqual(["status"]);
      const audit = await tablePrivileges("credentialtrack_rls", "audit_events");
      expect(audit).toContain("INSERT");
      expect(audit).not.toContain("UPDATE");
      expect(audit).not.toContain("DELETE");
    });

    it.each([
      ["withdrawal_reason", "'membership_removed'"],
      ["completed_at", "now()"],
      ["withdrawn_by_user_id", `'${randomUUID()}'`],
      ["organization_id", `'${randomUUID()}'`],
      ["cohort_id", `'${randomUUID()}'`],
      ["user_id", `'${randomUUID()}'`],
    ])("the app cannot set %s directly (42501)", async (column, value) => {
      await asApp(coordA, async (db) => {
        const error = await attempt(
          db,
          `UPDATE enrollments SET ${column} = ${value} WHERE id = $1`,
          [E.l1Active],
        );
        expect(error?.code).toBe("42501");
      });
    });

    it("no DELETE for anyone in the app", async () => {
      await asApp(ownerA, async (db) => {
        expect(
          (await attempt(db, "DELETE FROM enrollments WHERE id = $1", [E.l1Active]))?.code,
        ).toBe("42501");
      });
    });

    it.each([
      ["status 'completed'", "status", "'completed'"],
      ["a withdrawal reason", "withdrawal_reason", "'staff'"],
      ["a note", "withdrawal_note", "'x'"],
      ["completed_at", "completed_at", "now()"],
    ])("a new enrollment cannot start with %s", async (_label, column, value) => {
      await asApp(coordA, async (db) => {
        const error = await attempt(
          db,
          `INSERT INTO enrollments (organization_id, cohort_id, user_id, enrolled_by_user_id, ${column})
           VALUES ($1, $2, $3, $4, ${value})`,
          [A.id, C.open, L3.id, S_USERS.coordinator.id],
        );
        expect(error?.code).toBe("23514");
      });
    });
  });

  // ------------------------------------------------------ definer-function security

  describe("security-definer functions", () => {
    const DEFINERS = [
      "is_active_learner",
      "learner_can_access_cohort",
      "learner_can_access_program",
      "memberships_withdraw_enrollments",
      "cohorts_withdraw_on_cancel",
    ];

    it("are owned by the helper role, with a fixed search_path", async () => {
      const { rows } = await admin.query(
        `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname = ANY($1) ORDER BY p.proname`,
        [DEFINERS],
      );
      expect(rows.map((r) => r.proname).sort()).toEqual([...DEFINERS].sort());
      for (const r of rows) {
        expect(r).toMatchObject({ prosecdef: true, owner: "credentialtrack_rls" });
        expect(r.proconfig).toEqual(["search_path=pg_catalog"]);
      }
    });

    it("EXECUTE: helpers for the app role only; trigger functions not for the app or PUBLIC", async () => {
      const can = async (role: string, fn: string) =>
        (await admin.query("SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok", [role, fn]))
          .rows[0].ok as boolean;
      for (const fn of [
        "app.is_active_learner(uuid, uuid)",
        "app.learner_can_access_cohort(uuid, uuid)",
        "app.learner_can_access_program(uuid, uuid)",
      ]) {
        expect(await can("credentialtrack_app", fn)).toBe(true);
      }
      for (const fn of [
        "app.memberships_withdraw_enrollments()",
        "app.cohorts_withdraw_on_cancel()",
        "app.enrollments_guard()",
      ]) {
        expect(await can("credentialtrack_app", fn)).toBe(false);
      }
      const { rows } = await admin.query(
        `SELECT p.proname, p.proacl::text AS acl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname = ANY($1)`,
        [[...DEFINERS, "enrollments_guard"]],
      );
      for (const r of rows) expect(r.acl).not.toMatch(/(^|[{,])=X/); // no PUBLIC execute
    });

    it("the app role cannot switch to the helper role or call trigger functions", async () => {
      await asApp(ownerA, async (db) => {
        expect((await attempt(db, "SET ROLE credentialtrack_rls"))?.code).toBe("42501");
        expect(await attempt(db, "SELECT app.memberships_withdraw_enrollments()")).not.toBeNull();
      });
    });

    it("helpers reveal nothing to anyone else", async () => {
      // is_active_learner answers only enrollment managers of the CURRENT organization.
      const ask = (ctx: Ctx, orgId: string, userId: string) =>
        asApp(
          ctx,
          async (db) =>
            (await db.query("SELECT app.is_active_learner($1, $2) AS ok", [orgId, userId])).rows[0]
              .ok,
        );
      expect(await ask(coordA, A.id, L1.id)).toBe(true);
      expect(await ask(inA(S_USERS.assessor), A.id, L1.id)).toBe(false); // not a manager
      expect(await ask(inA(L2), A.id, L1.id)).toBe(false); // a learner asking
      expect(await ask(coordA, B.id, LB.id)).toBe(false); // other organization
      // learner_can_access_cohort answers only for the CALLING user.
      const access = (ctx: Ctx, cohortId: string) =>
        asApp(
          ctx,
          async (db) =>
            (await db.query("SELECT app.learner_can_access_cohort($1, $2) AS ok", [A.id, cohortId]))
              .rows[0].ok,
        );
      expect(await access(inA(L1), C.active)).toBe(true);
      expect(await access(coordA, C.active)).toBe(false); // staff are not "enrolled"
      expect(await access(inA(L3), C.active)).toBe(false);
    });
  });

  // ------------------------------------------------------- RLS = permission matrix

  describe("database behavior matches permissions.ts", () => {
    const ROLES: MemberRole[] = ["owner", "admin", "coordinator", "assessor", "learner"];
    const actorFor = (role: MemberRole) => (role === "learner" ? L2 : S_USERS[role]);

    it.each(ROLES)("%s: view all / enrol / withdraw / complete", async (role) => {
      const me = actorFor(role);
      const canView = hasPermission(role, "enrollments:view");
      const canManage = hasPermission(role, "learners:enroll");
      await asApp(inA(me), async (db) => {
        // Someone else's enrollment (L1's).
        expect(await count(db, "SELECT 1 FROM enrollments WHERE id = $1", [E.l1Active])).toBe(
          canView ? 1 : 0,
        );
        const insertError = await attempt(db, enrolSql, [A.id, C.open, L3.id, me.id]);
        if (canManage) expect(insertError).toBeNull();
        else expect(insertError?.code).toMatch(/^(42501|23514)$/);
        for (const status of ["withdrawn", "completed"]) {
          await db.query("SAVEPOINT s");
          const res = await db.query("UPDATE enrollments SET status = $2 WHERE id = $1", [
            E.l1Active,
            status,
          ]);
          expect(res.rowCount).toBe(canManage ? 1 : 0);
          await db.query("ROLLBACK TO SAVEPOINT s");
        }
      });
    });

    it("learners (records:view-own) see exactly their own enrollments, every status", async () => {
      expect(hasPermission("learner", "records:view-own")).toBe(true);
      const own = (u: { id: string }) =>
        asApp(inA(u), async (db) =>
          (await db.query("SELECT id FROM enrollments ORDER BY id")).rows.map((r) => r.id),
        );
      expect(await own(L1)).toEqual([E.l1Active, E.l1Completed].sort());
      expect(await own(L2)).toEqual([E.l2Withdrawn, E.l2InDone].sort()); // incl. withdrawn
      expect(await own(L3)).toEqual([]);
    });

    it("enrolling relies on cohort-edit rights (FOR SHARE): learners:enroll is a subset of cohorts:manage", () => {
      for (const role of ROLES) {
        if (hasPermission(role, "learners:enroll"))
          expect(hasPermission(role, "cohorts:manage")).toBe(true);
      }
    });
  });

  // ------------------------------------------------------------------ fails closed

  describe("tenant isolation (fails closed)", () => {
    it.each<[string, Ctx]>([
      ["no context", {}],
      ["user without organization", { userId: S_USERS.owner.id }],
      ["member of B with A as context", { userId: B_COORD.id, orgId: A.id }],
      ["outsider", { userId: OUTSIDER.id, orgId: A.id }],
      ["disabled learner", { userId: LDIS.id, orgId: A.id }],
      ["Platform Admin (not a member)", { userId: USERS.pat.id, orgId: A.id }],
    ])("%s sees no enrollments, cohorts or programs", async (_label, ctx) => {
      await asApp(ctx, async (db) => {
        expect(
          await count(db, "SELECT 1 FROM enrollments WHERE organization_id = $1", [A.id]),
        ).toBe(0);
        expect(await count(db, "SELECT 1 FROM cohorts WHERE organization_id = $1", [A.id])).toBe(0);
        expect(await count(db, "SELECT 1 FROM programs WHERE organization_id = $1", [A.id])).toBe(
          0,
        );
      });
    });

    it("a suspended organization blocks staff and learners", async () => {
      await admin.query("BEGIN");
      try {
        await admin.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [A.id]);
        // (admin's uncommitted change is not visible to other connections; check inside it)
        await admin.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [L1.id, A.id],
        );
        await admin.query("SET LOCAL ROLE credentialtrack_app");
        expect((await admin.query("SELECT 1 FROM enrollments")).rowCount).toBe(0);
        expect((await admin.query("SELECT 1 FROM cohorts")).rowCount).toBe(0);
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    it("an enrollment cannot point at another organization's cohort, or be created for another organization", async () => {
      await asApp(coordA, async (db) => {
        expect(
          (await attempt(db, enrolSql, [A.id, C.b, L3.id, S_USERS.coordinator.id]))?.code,
        ).toBe("23503");
        // Another organization in the row: refused (the guard runs before RLS and refuses first).
        const other = await attempt(db, enrolSql, [B.id, C.b, LB.id, S_USERS.coordinator.id]);
        expect(other?.code).toMatch(/^(42501|23514)$/);
        // enrolled_by must be the caller.
        expect((await attempt(db, enrolSql, [A.id, C.open, L3.id, S_USERS.owner.id]))?.code).toBe(
          "42501",
        );
      });
    });
  });

  // --------------------------------------------------------------------- rules

  describe("rules", () => {
    it("only active learners can be enrolled", async () => {
      await asApp(coordA, async (db) => {
        for (const u of [S_USERS.assessor, LDIS, OUTSIDER, B_COORD]) {
          const error = await attempt(db, enrolSql, [A.id, C.open, u.id, S_USERS.coordinator.id]);
          expect(error?.message).toBe("Only learners can be enrolled");
        }
      });
    });

    it.each([
      [C.done, "This cohort is not open for new enrollments"],
      [C.cancelled, "This cohort is not open for new enrollments"],
      [C.archivedProgram, "Archived programs cannot receive new enrollments"],
    ])("closed cohort / archived program %#: refused", async (cohortId, message) => {
      await asApp(coordA, async (db) => {
        const error = await attempt(db, enrolSql, [A.id, cohortId, L3.id, S_USERS.coordinator.id]);
        expect(error?.message).toBe(message);
      });
    });

    it("no second active or completed enrollment; re-enrolling after a withdrawal keeps history", async () => {
      await asApp(coordA, async (db) => {
        expect(
          (await attempt(db, enrolSql, [A.id, C.active, L1.id, S_USERS.coordinator.id]))?.code,
        ).toBe("23505"); // active exists
        expect(
          (await attempt(db, enrolSql, [A.id, C.open, L1.id, S_USERS.coordinator.id]))?.code,
        ).toBe("23505"); // completed exists
        // L2 was withdrawn from C.active: a NEW row is allowed, the old one stays withdrawn.
        expect(
          await attempt(db, enrolSql, [A.id, C.active, L2.id, S_USERS.coordinator.id]),
        ).toBeNull();
        const { rows } = await db.query(
          "SELECT status FROM enrollments WHERE cohort_id = $1 AND user_id = $2 ORDER BY created_at, status",
          [C.active, L2.id],
        );
        expect(rows.map((r) => r.status).sort()).toEqual(["active", "withdrawn"]);
      });
    });

    it("withdraw / complete: database sets who, when and the reason; final states are frozen", async () => {
      await asApp(coordA, async (db) => {
        await db.query(
          "UPDATE enrollments SET status = 'withdrawn', withdrawal_note = 'Moved away' WHERE id = $1",
          [E.l1Active],
        );
        const { rows } = await db.query(
          "SELECT withdrawn_at, withdrawn_by_user_id, withdrawal_reason, withdrawal_note FROM enrollments WHERE id = $1",
          [E.l1Active],
        );
        expect(rows[0]).toMatchObject({
          withdrawn_by_user_id: S_USERS.coordinator.id,
          withdrawal_reason: "staff",
          withdrawal_note: "Moved away",
        });
        expect(rows[0].withdrawn_at).not.toBeNull();
        for (const [id, sql] of [
          [E.l1Active, "UPDATE enrollments SET status = 'active' WHERE id = $1"],
          [E.l1Active, "UPDATE enrollments SET withdrawal_note = 'edit' WHERE id = $1"],
          [E.l1Completed, "UPDATE enrollments SET status = 'withdrawn' WHERE id = $1"],
        ] as const) {
          expect((await attempt(db, sql, [id]))?.message).toBe(
            "Completed or withdrawn enrollments cannot be changed",
          );
        }
        // A note cannot be set on an active enrollment or when completing.
        expect(
          (await attempt(db, "UPDATE enrollments SET withdrawal_note = 'x' WHERE id = $1", [E.lbA]))
            ?.message,
        ).toBe("Withdrawal details can only be set when withdrawing");
        const done = await db.query(
          "UPDATE enrollments SET status = 'completed' WHERE id = $1 RETURNING completed_at, completed_by_user_id",
          [E.lbA],
        );
        expect(done.rows[0].completed_by_user_id).toBe(S_USERS.coordinator.id);
      });
    });

    it("staff can still complete or withdraw active enrollments of a completed cohort", async () => {
      await asApp(coordA, async (db) => {
        expect(
          (
            await db.query("UPDATE enrollments SET status = 'completed' WHERE id = $1", [
              E.l2InDone,
            ])
          ).rowCount,
        ).toBe(1);
      });
    });
  });

  // ------------------------------------------------------------ learner access

  describe("learner access to cohorts and programs", () => {
    const visible = (u: { id: string }) =>
      asApp(inA(u), async (db) => ({
        cohorts: (await db.query("SELECT id FROM cohorts ORDER BY id")).rows.map((r) => r.id),
        programs: (await db.query("SELECT id FROM programs ORDER BY id")).rows.map((r) => r.id),
      }));

    it("active and completed enrollments give access; withdrawn ones never do", async () => {
      expect(await visible(L1)).toEqual({ cohorts: [C.active, C.open].sort(), programs: [P.a] });
      // L2: withdrawn from C.active, active in C.done -> only C.done.
      expect(await visible(L2)).toEqual({ cohorts: [C.done], programs: [P.a] });
      expect(await visible(L3)).toEqual({ cohorts: [], programs: [] });
      expect(await visible(LDIS)).toEqual({ cohorts: [], programs: [] }); // disabled membership
    });

    it("a disabled membership keeps its enrollment active (no automatic withdrawal)", async () => {
      expect(
        (await admin.query("SELECT status FROM enrollments WHERE id = $1", [E.dis])).rows[0].status,
      ).toBe("active");
    });

    it("withdrawing removes access immediately", async () => {
      await asApp(coordA, async (db) => {
        await db.query("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [E.l1Active]);
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [L1.id, A.id],
        );
        const ids = (await db.query("SELECT id FROM cohorts")).rows.map((r) => r.id);
        expect(ids).toEqual([C.open]); // the completed one remains
      });
    });

    it("learners never see other learners' rows or staff-only data", async () => {
      await asApp(inA(L1), async (db) => {
        expect(await count(db, "SELECT 1 FROM enrollments WHERE user_id <> $1", [L1.id])).toBe(0);
        expect((await attempt(db, enrolSql, [A.id, C.open, L1.id, L1.id]))?.code).toMatch(
          /^(42501|23514)$/,
        );
      });
    });
  });

  // ---------------------------------------------------------------- automation

  describe("automatic withdrawals", () => {
    it("removing a member withdraws only their ACTIVE enrollments in that organization, audited", async () => {
      await asApp(ownerA, async (db) => {
        await db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          L1.id,
        ]);
        const { rows } = await db.query(
          "SELECT id, status, withdrawal_reason, withdrawn_by_user_id FROM enrollments WHERE user_id = $1 ORDER BY id",
          [L1.id],
        );
        expect(rows.find((r) => r.id === E.l1Active)).toMatchObject({
          status: "withdrawn",
          withdrawal_reason: "membership_removed",
          withdrawn_by_user_id: S_USERS.owner.id,
        });
        expect(rows.find((r) => r.id === E.l1Completed)).toMatchObject({ status: "completed" });
        const audit = await db.query(
          "SELECT actor_user_id, details FROM audit_events WHERE action = 'enrollment.withdrawn' AND target_id = $1",
          [E.l1Active],
        );
        expect(audit.rows).toEqual([
          {
            actor_user_id: S_USERS.owner.id,
            details: { cohortId: C.active, userId: L1.id, reason: "membership_removed" },
          },
        ]);
      });
    });

    it("never touches another organization: the same learner in A and B", async () => {
      // One rolled-back transaction: remove LB from A AS THE APP ROLE (owner of A), then read
      // B's enrollment as the superuser (A's owner cannot see B's rows at all).
      await admin.query("BEGIN");
      try {
        await admin.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [S_USERS.owner.id, A.id],
        );
        await admin.query("SET LOCAL ROLE credentialtrack_app");
        await admin.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          LB.id,
        ]);
        await admin.query("RESET ROLE");
        const status = async (id: string) =>
          (await admin.query("SELECT status FROM enrollments WHERE id = $1", [id])).rows[0].status;
        expect(await status(E.lbA)).toBe("withdrawn");
        expect(await status(E.lbB)).toBe("active"); // organization B untouched
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    it("a learner leaving on their own is withdrawn the same way", async () => {
      await admin.query("BEGIN");
      try {
        await admin.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [LB.id, A.id],
        );
        await admin.query("SET LOCAL ROLE credentialtrack_app");
        await admin.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          LB.id,
        ]);
        await admin.query("RESET ROLE");
        const { rows } = await admin.query(
          "SELECT status, withdrawal_reason, withdrawn_by_user_id FROM enrollments WHERE id = $1",
          [E.lbA],
        );
        expect(rows[0]).toEqual({
          status: "withdrawn",
          withdrawal_reason: "membership_removed",
          withdrawn_by_user_id: LB.id,
        });
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    it("cancelling a cohort withdraws its active enrollments (audited); completing one changes nothing", async () => {
      await asApp(coordA, async (db) => {
        await db.query("UPDATE cohorts SET status = 'cancelled' WHERE id = $1", [C.active]);
        const { rows } = await db.query(
          "SELECT id, status, withdrawal_reason FROM enrollments WHERE cohort_id = $1",
          [C.active],
        );
        expect(rows.find((r) => r.id === E.l1Active)).toMatchObject({
          status: "withdrawn",
          withdrawal_reason: "cohort_cancelled",
        });
        expect(rows.find((r) => r.id === E.l2Withdrawn)).toMatchObject({
          withdrawal_reason: "staff",
        });
        // Audit events are readable by owners and admins only (Stage 5): read them as the owner,
        // in this same (rolled-back) transaction.
        await db.query("SELECT set_config('app.user_id', $1, true)", [S_USERS.owner.id]);
        expect(
          await count(
            db,
            "SELECT 1 FROM audit_events WHERE action = 'enrollment.withdrawn' AND details->>'reason' = 'cohort_cancelled' AND details->>'cohortId' = $1",
            [C.active],
          ),
        ).toBeGreaterThanOrEqual(3); // L1, LB, LDIS
        // B's cohort is untouched.
        expect(
          (await admin.query("SELECT status FROM enrollments WHERE id = $1", [E.lbB])).rows[0]
            .status,
        ).toBe("active");
      });
      // Completing a cohort: enrollments stay as they are.
      await asApp(coordA, async (db) => {
        await db.query("UPDATE cohorts SET status = 'completed' WHERE id = $1", [C.active]);
        expect(
          (await db.query("SELECT status FROM enrollments WHERE id = $1", [E.l1Active])).rows[0]
            .status,
        ).toBe("active");
      });
    });

    it("a role change away from learner withdraws nothing", async () => {
      await asApp(ownerA, async (db) => {
        await db.query(
          "UPDATE memberships SET role = 'assessor' WHERE organization_id = $1 AND user_id = $2",
          [A.id, L1.id],
        );
        expect(
          (await db.query("SELECT status FROM enrollments WHERE id = $1", [E.l1Active])).rows[0]
            .status,
        ).toBe("active");
      });
    });
  });

  // ------------------------------------------- removed, then invited back (committed)

  it("after being removed and invited back, NO earlier enrollment gives access; a new one does", async () => {
    const R = mk("returning");
    await admin.query("INSERT INTO users (id, cognito_sub, name) VALUES ($1, $2, 'T66')", [
      R.id,
      R.sub,
    ]);
    ALL.push(R);
    const programId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const later = randomUUID();
    await admin.query(
      "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
      [programId, A.id, `Returning ${run}`, S_USERS.owner.id],
    );
    for (const [id, name] of [
      [first, "First"],
      [second, "Second"],
      [later, "Later"],
    ]) {
      await admin.query(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,$4,'2027-01-01','2027-06-30','active')`,
        [id, A.id, programId, name],
      );
    }
    await admin.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
      [A.id, R.id],
    );
    const completedId = await commitAs(coordA, async (db) => {
      const done = await enrol(db, A.id, first, R.id, S_USERS.coordinator.id);
      await db.query("UPDATE enrollments SET status = 'completed' WHERE id = $1", [done]);
      await enrol(db, A.id, second, R.id, S_USERS.coordinator.id); // active
      return done;
    });
    const cohortsFor = () =>
      asApp(inA(R), async (db) =>
        (await db.query("SELECT id FROM cohorts ORDER BY id")).rows.map((r) => r.id),
      );
    expect(await cohortsFor()).toEqual([first, second].sort());

    // Removed (active -> withdrawn, completed stays completed), then invited back.
    await commitAs(ownerA, (db) =>
      db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [A.id, R.id]),
    );
    await admin.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
      [A.id, R.id],
    );
    const history = await asApp(
      inA(R),
      async (db) => (await db.query("SELECT id, status FROM enrollments ORDER BY created_at")).rows,
    );
    expect(history.map((h) => h.status).sort()).toEqual(["completed", "withdrawn"]); // history visible
    expect(history.map((h) => h.id)).toContain(completedId);
    expect(await cohortsFor()).toEqual([]); // ...but no access, not even through the completed one
    await asApp(inA(R), async (db) => {
      expect(await count(db, "SELECT 1 FROM programs WHERE id = $1", [programId])).toBe(0);
    });

    // A NEW enrollment (current membership) gives access to that cohort only.
    await commitAs(coordA, (db) => enrol(db, A.id, later, R.id, S_USERS.coordinator.id));
    expect(await cohortsFor()).toEqual([later]);
  });

  it("a forged created_at cannot bypass the current-membership rule", async () => {
    const F = mk("forger-target");
    await admin.query("INSERT INTO users (id, cognito_sub, name) VALUES ($1, $2, 'T66')", [
      F.id,
      F.sub,
    ]);
    ALL.push(F);
    const [oldCohort, newCohort] = [randomUUID(), randomUUID()];
    for (const [id, name] of [
      [oldCohort, "Forge old"],
      [newCohort, "Forge new"],
    ]) {
      await admin.query(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,$4,'2027-01-01','2027-06-30','active')`,
        [id, A.id, P.a, `${name} ${run}`],
      );
    }
    await admin.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
      [A.id, F.id],
    );
    // An enrollment completed during the FIRST membership...
    const oldId = await commitAs(coordA, async (db) => {
      const id = await enrol(db, A.id, oldCohort, F.id, S_USERS.coordinator.id);
      await db.query("UPDATE enrollments SET status = 'completed' WHERE id = $1", [id]);
      return id;
    });
    // ...then removed and invited back (a new membership with a later created_at).
    await commitAs(ownerA, (db) =>
      db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [A.id, F.id]),
    );
    await admin.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
      [A.id, F.id],
    );
    const membershipStart = (
      await admin.query(
        "SELECT created_at FROM memberships WHERE organization_id = $1 AND user_id = $2",
        [A.id, F.id],
      )
    ).rows[0].created_at as Date;

    await asApp(coordA, async (db) => {
      // 1. Re-dating the OLD enrollment into the current membership: no privilege at all.
      for (const value of ["now()", "'2999-01-01'"]) {
        const error = await attempt(
          db,
          `UPDATE enrollments SET created_at = ${value} WHERE id = $1`,
          [oldId],
        );
        expect(error?.code).toBe("42501");
      }
      // 2. A forged created_at on INSERT is replaced by the database's own time.
      const { rows } = await db.query(
        `INSERT INTO enrollments (organization_id, cohort_id, user_id, enrolled_by_user_id, created_at)
         VALUES ($1, $2, $3, $4, '1999-01-01') RETURNING created_at`,
        [A.id, newCohort, F.id, S_USERS.coordinator.id],
      );
      expect(new Date(rows[0].created_at).getTime()).toBeGreaterThanOrEqual(
        membershipStart.getTime(),
      );
      expect(new Date(rows[0].created_at).getFullYear()).toBeGreaterThan(1999);
    });
    // The old completed enrollment still gives no access; its stored created_at is unchanged.
    const stored = (await admin.query("SELECT created_at FROM enrollments WHERE id = $1", [oldId]))
      .rows[0].created_at as Date;
    expect(stored.getTime()).toBeLessThan(membershipStart.getTime());
    await asApp(inA(F), async (db) => {
      expect(await count(db, "SELECT 1 FROM cohorts WHERE id = $1", [oldCohort])).toBe(0);
      expect(await count(db, "SELECT 1 FROM programs WHERE id = $1", [P.a])).toBe(0);
    });
  });

  // --------------------------------------------------------------------- races

  describe("races (two real connections)", () => {
    async function open(ctx: Ctx) {
      const client = await pool.connect();
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [ctx.userId ?? "", ctx.orgId ?? ""],
      );
      return client;
    }
    const pending = <T>(p: Promise<T>) => {
      const state = { settled: false };
      const wrapped = p.then(
        (v) => ({ ok: true as const, v }),
        (e: { message: string; code?: string }) => ({ ok: false as const, e }),
      );
      void wrapped.finally(() => (state.settled = true));
      return { state, result: wrapped };
    };
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    async function freshLearner(label: string) {
      const u = mk(label);
      ALL.push(u);
      await admin.query("INSERT INTO users (id, cognito_sub, name) VALUES ($1, $2, 'T66')", [
        u.id,
        u.sub,
      ]);
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
        [A.id, u.id],
      );
      return u;
    }
    async function freshCohort() {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date)
         VALUES ($1,$2,$3,$4,'2027-01-01','2027-06-30')`,
        [id, A.id, P.a, `Race ${randomUUID().slice(0, 6)}`],
      );
      return id;
    }

    it("enrol first, then remove the member: the removal waits and withdraws the new enrollment", async () => {
      const u = await freshLearner("race1");
      const cohortId = await freshCohort();
      const enroller = await open(coordA);
      const remover = await open(ownerA);
      try {
        const id = await enrol(enroller, A.id, cohortId, u.id, S_USERS.coordinator.id);
        const removal = pending(
          remover.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
            A.id,
            u.id,
          ]),
        );
        await wait(300);
        expect(removal.state.settled).toBe(false); // waits for the enrollment's lock
        await enroller.query("COMMIT");
        expect((await removal.result).ok).toBe(true);
        await remover.query("COMMIT");
        const { rows } = await admin.query(
          "SELECT status, withdrawal_reason FROM enrollments WHERE id = $1",
          [id],
        );
        expect(rows[0]).toEqual({ status: "withdrawn", withdrawal_reason: "membership_removed" });
      } finally {
        await enroller.query("ROLLBACK").catch(() => {});
        await remover.query("ROLLBACK").catch(() => {});
        enroller.release();
        remover.release();
      }
    });

    it("remove first, then enrol: the enrollment waits and is refused", async () => {
      const u = await freshLearner("race2");
      const cohortId = await freshCohort();
      const enroller = await open(coordA);
      const remover = await open(ownerA);
      try {
        await remover.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          u.id,
        ]);
        const enrolling = pending(enrol(enroller, A.id, cohortId, u.id, S_USERS.coordinator.id));
        await wait(300);
        expect(enrolling.state.settled).toBe(false);
        await remover.query("COMMIT");
        const outcome = await enrolling.result;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.e.message).toBe("Only learners can be enrolled");
      } finally {
        await enroller.query("ROLLBACK").catch(() => {});
        await remover.query("ROLLBACK").catch(() => {});
        enroller.release();
        remover.release();
      }
      expect(
        (await admin.query("SELECT 1 FROM enrollments WHERE user_id = $1", [u.id])).rowCount,
      ).toBe(0);
    });

    it("enrol first, then cancel the cohort: the cancellation waits and withdraws it", async () => {
      const u = await freshLearner("race3");
      const cohortId = await freshCohort();
      const enroller = await open(coordA);
      const canceller = await open(inA(S_USERS.admin));
      try {
        const id = await enrol(enroller, A.id, cohortId, u.id, S_USERS.coordinator.id);
        const cancel = pending(
          canceller.query("UPDATE cohorts SET status = 'cancelled' WHERE id = $1", [cohortId]),
        );
        await wait(300);
        expect(cancel.state.settled).toBe(false); // waits for the FOR SHARE lock
        await enroller.query("COMMIT");
        expect((await cancel.result).ok).toBe(true);
        await canceller.query("COMMIT");
        const { rows } = await admin.query(
          "SELECT status, withdrawal_reason FROM enrollments WHERE id = $1",
          [id],
        );
        expect(rows[0]).toEqual({ status: "withdrawn", withdrawal_reason: "cohort_cancelled" });
      } finally {
        await enroller.query("ROLLBACK").catch(() => {});
        await canceller.query("ROLLBACK").catch(() => {});
        enroller.release();
        canceller.release();
      }
    });

    it("cancel first, then enrol: the enrollment waits and is refused", async () => {
      const u = await freshLearner("race4");
      const cohortId = await freshCohort();
      const enroller = await open(coordA);
      const canceller = await open(inA(S_USERS.admin));
      try {
        await canceller.query("UPDATE cohorts SET status = 'cancelled' WHERE id = $1", [cohortId]);
        const enrolling = pending(enrol(enroller, A.id, cohortId, u.id, S_USERS.coordinator.id));
        await wait(300);
        expect(enrolling.state.settled).toBe(false);
        await canceller.query("COMMIT");
        const outcome = await enrolling.result;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok)
          expect(outcome.e.message).toBe("This cohort is not open for new enrollments");
      } finally {
        await enroller.query("ROLLBACK").catch(() => {});
        await canceller.query("ROLLBACK").catch(() => {});
        enroller.release();
        canceller.release();
      }
    });
    it.each([
      ["withdraw", "complete", "withdrawn", "completed"],
      ["complete", "withdraw", "completed", "withdrawn"],
      ["withdraw", "withdraw", "withdrawn", "withdrawn"],
    ])(
      "two staff at once: %s first, then %s -> only the first succeeds",
      async (_first, _second, firstStatus, secondStatus) => {
        const u = await freshLearner(`race-${firstStatus}-${secondStatus}`);
        const cohortId = await freshCohort();
        const id = await commitAs(coordA, (db) =>
          enrol(db, A.id, cohortId, u.id, S_USERS.coordinator.id),
        );
        const one = await open(coordA);
        const two = await open(inA(S_USERS.admin));
        try {
          // Staff 1 locks the row (as the service does) and changes it, not yet committed.
          await one.query("SELECT 1 FROM enrollments WHERE id = $1 FOR UPDATE", [id]);
          await one.query("UPDATE enrollments SET status = $2 WHERE id = $1", [id, firstStatus]);
          // Staff 2 tries at the same moment: waits for the row lock...
          const second = pending(
            two.query("UPDATE enrollments SET status = $2 WHERE id = $1", [id, secondStatus]),
          );
          await wait(300);
          expect(second.state.settled).toBe(false);
          await one.query("COMMIT");
          // ...and is then refused: the enrollment is already final.
          const outcome = await second.result;
          expect(outcome.ok).toBe(false);
          if (!outcome.ok)
            expect(outcome.e.message).toBe("Completed or withdrawn enrollments cannot be changed");
        } finally {
          await one.query("ROLLBACK").catch(() => {});
          await two.query("ROLLBACK").catch(() => {});
          one.release();
          two.release();
        }
        const { rows } = await admin.query(
          "SELECT status, completed_by_user_id, withdrawn_by_user_id, withdrawal_reason FROM enrollments WHERE id = $1",
          [id],
        );
        // Consistent final state from staff 1 only.
        expect(rows[0]).toEqual(
          firstStatus === "completed"
            ? {
                status: "completed",
                completed_by_user_id: S_USERS.coordinator.id,
                withdrawn_by_user_id: null,
                withdrawal_reason: null,
              }
            : {
                status: "withdrawn",
                completed_by_user_id: null,
                withdrawn_by_user_id: S_USERS.coordinator.id,
                withdrawal_reason: "staff",
              },
        );
      },
    );
  });

  // -------------------------------------------- organization deletion (triggers installed)

  it("deleting an organization with members and enrollments works and leaves nothing behind", async () => {
    await admin.query("BEGIN");
    try {
      await admin.query("DELETE FROM organizations WHERE id = $1", [A.id]);
      const left = async (sql: string) => (await admin.query(sql, [A.id])).rowCount;
      expect(await left("SELECT 1 FROM enrollments WHERE organization_id = $1")).toBe(0);
      expect(await left("SELECT 1 FROM memberships WHERE organization_id = $1")).toBe(0);
      expect(await left("SELECT 1 FROM cohorts WHERE organization_id = $1")).toBe(0);
      expect(await left("SELECT 1 FROM audit_events WHERE organization_id = $1")).toBe(0);
      // Organization B (shares learner LB) is untouched.
      expect(
        (await admin.query("SELECT status FROM enrollments WHERE id = $1", [E.lbB])).rows[0].status,
      ).toBe("active");
    } finally {
      await admin.query("ROLLBACK");
    }
    expect(
      (await admin.query("SELECT 1 FROM enrollments WHERE id = $1", [E.l1Active])).rowCount,
    ).toBe(1);
  });
});
