import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasPermission, type MemberRole } from "@/server/authz/permissions";
import { COHORT_TRANSITIONS } from "@/server/training/cohorts";
import { TEST_DB, USERS, asApp, attempt, count, hasTestDatabase, type Ctx } from "./test-db";

/**
 * Programs and cohorts: row-level security, privileges and database rules (Stage 6.5),
 * against the real test database AS THE RESTRICTED APP ROLE.
 *
 * Own fixtures only (own users and organizations), so nothing here changes what the seeded
 * users can see in other test files running at the same time. Permission checks run inside
 * transactions that are rolled back.
 */
describe.skipIf(!hasTestDatabase)("programs and cohorts: RLS and rules (app role)", () => {
  let admin: pg.Client;
  let pool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const user = (label: string) => ({ id: randomUUID(), sub: `t65-${run}-${label}` });
  const ROLES: MemberRole[] = ["owner", "admin", "coordinator", "assessor", "learner"];
  const A_USERS = Object.fromEntries(ROLES.map((r) => [r, user(`a-${r}`)])) as Record<
    MemberRole,
    { id: string; sub: string }
  >;
  const OUTSIDER = user("outsider"); // member of nothing
  const DISABLED = user("disabled"); // coordinator of A, membership disabled
  const B_COORD = user("b-coord"); // coordinator of B
  const S_COORD = user("s-coord"); // coordinator of the suspended organization
  const ALL_USERS = [...Object.values(A_USERS), OUTSIDER, DISABLED, B_COORD, S_COORD];

  const org = (label: string) => ({ id: randomUUID(), slug: `t65-${run}-${label}` });
  const A = org("a");
  const B = org("b");
  const S = org("s"); // suspended

  const P = { a: randomUUID(), aArchived: randomUUID(), b: randomUUID(), s: randomUUID() };
  const C = { a: randomUUID(), b: randomUUID(), s: randomUUID() };

  const inA = (u: { id: string }): Ctx => ({ userId: u.id, orgId: A.id });
  const coordA = inA(A_USERS.coordinator);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    expect((await admin.query("SELECT current_database() AS d")).rows[0].d).toBe(
      "credentialtrack_test",
    );
    pool = new pg.Pool({ connectionString: TEST_DB.app, max: 4 });

    for (const u of ALL_USERS) {
      await admin.query("INSERT INTO users (id, cognito_sub, name) VALUES ($1, $2, 'T65')", [
        u.id,
        u.sub,
      ]);
    }
    for (const o of [A, B, S]) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1, $2, 'T65 Org', $3)",
        [o.id, o.slug, A_USERS.owner.id],
      );
    }
    const member = (o: { id: string }, u: { id: string }, role: MemberRole) =>
      admin.query("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)", [
        o.id,
        u.id,
        role,
      ]);
    for (const role of ROLES) await member(A, A_USERS[role], role);
    await member(A, DISABLED, "coordinator");
    await admin.query(
      "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
      [A.id, DISABLED.id],
    );
    await member(B, A_USERS.owner, "owner"); // B needs an owner; A's owner owns B too
    await member(B, B_COORD, "coordinator");
    await member(S, A_USERS.owner, "owner");
    await member(S, S_COORD, "coordinator");

    const program = (id: string, o: { id: string }, name: string, status = "active") =>
      admin.query(
        "INSERT INTO programs (id, organization_id, name, status, created_by_user_id) VALUES ($1, $2, $3, $4, $5)",
        [id, o.id, name, status, A_USERS.owner.id],
      );
    await program(P.a, A, "Aged Care");
    await program(P.aArchived, A, "Old Program", "archived");
    await program(P.b, B, "Aged Care"); // same name, other organization: allowed
    await program(P.s, S, "Suspended Org Program");
    const cohort = (id: string, o: { id: string }, programId: string) =>
      admin.query(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date)
         VALUES ($1, $2, $3, 'March intake', '2027-03-01', '2027-06-30')`,
        [id, o.id, programId],
      );
    await cohort(C.a, A, P.a);
    await cohort(C.b, B, P.b);
    await cohort(C.s, S, P.s);
    await admin.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [S.id]);
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, S.id]]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [ALL_USERS.map((u) => u.id)]);
    await admin.end();
    await pool.end();
  });

  // ------------------------------------------------------- RLS = permission matrix

  describe("database behavior matches permissions.ts for every role", () => {
    const cases = ROLES.flatMap((role) =>
      (["programs", "cohorts"] as const).map((table) => [role, table] as const),
    );

    it.each(cases)("%s on %s: view / create / update", async (role, table) => {
      const canView = hasPermission(role, `${table}:view`);
      const canManage = hasPermission(role, `${table}:manage`);
      const id = table === "programs" ? P.a : C.a;
      const me = A_USERS[role];

      await asApp(inA(me), async (db) => {
        expect(await count(db, `SELECT 1 FROM ${table} WHERE id = $1`, [id])).toBe(canView ? 1 : 0);

        const insert =
          table === "programs"
            ? attempt(
                db,
                "INSERT INTO programs (organization_id, name, created_by_user_id) VALUES ($1, $2, $3)",
                [A.id, `New by ${role}`, me.id],
              )
            : attempt(
                db,
                `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, created_by_user_id)
                 VALUES ($1, $2, $3, '2027-01-01', '2027-02-01', $4)`,
                [A.id, P.a, `New by ${role}`, me.id],
              );
        const insertError = await insert;
        if (canManage) expect(insertError).toBeNull();
        else expect(insertError?.code).toBe("42501");

        const updated = await db.query(`UPDATE ${table} SET name = $2 WHERE id = $1`, [
          id,
          `Renamed by ${role}`,
        ]);
        expect(updated.rowCount).toBe(canManage ? 1 : 0);
      });
    });

    it("learners have no access yet (until the Enrollments step)", () => {
      expect(hasPermission("learner", "programs:view")).toBe(false);
      expect(hasPermission("learner", "cohorts:view")).toBe(false);
    });
  });

  // ------------------------------------------------------------- tenant isolation

  describe("tenant isolation (fails closed)", () => {
    const visible = (ctx: Ctx) =>
      asApp(ctx, async (db) => ({
        programs: (await db.query("SELECT id FROM programs")).rows.map((r) => r.id).sort(),
        cohorts: (await db.query("SELECT id FROM cohorts")).rows.map((r) => r.id).sort(),
      }));

    it("a member sees exactly their organization's rows", async () => {
      expect(await visible(coordA)).toEqual({
        programs: [P.a, P.aArchived].sort(),
        cohorts: [C.a],
      });
      expect(await visible({ userId: B_COORD.id, orgId: B.id })).toEqual({
        programs: [P.b],
        cohorts: [C.b],
      });
    });

    it.each<[string, Ctx]>([
      ["no context at all", {}],
      ["user without organization context", { userId: A_USERS.owner.id }],
      ["organization context without user", { orgId: A.id }],
      ["member of B with A as context", { userId: B_COORD.id, orgId: A.id }],
      ["outsider with A as context", { userId: OUTSIDER.id, orgId: A.id }],
      ["disabled membership", { userId: DISABLED.id, orgId: A.id }],
      ["member of a suspended organization", { userId: S_COORD.id, orgId: S.id }],
      ["Platform Admin (not a member)", { userId: USERS.pat.id, orgId: A.id }],
    ])("%s: sees nothing", async (_label, ctx) => {
      expect(await visible(ctx)).toEqual({ programs: [], cohorts: [] });
    });

    it.each<[string, Ctx, string]>([
      ["outsider", { userId: OUTSIDER.id, orgId: A.id }, A.id],
      ["disabled membership", { userId: DISABLED.id, orgId: A.id }, A.id],
      ["suspended organization", { userId: S_COORD.id, orgId: S.id }, S.id],
      ["Platform Admin", { userId: USERS.pat.id, orgId: A.id }, A.id],
    ])("%s: cannot create programs", async (_label, ctx, orgId) => {
      await asApp(ctx, async (db) => {
        const error = await attempt(
          db,
          "INSERT INTO programs (organization_id, name, created_by_user_id) VALUES ($1, 'X', $2)",
          [orgId, ctx.userId],
        );
        expect(error?.code).toBe("42501");
      });
    });

    it("an A owner in A's context cannot see B's rows even by id", async () => {
      await asApp(inA(A_USERS.owner), async (db) => {
        expect(await count(db, "SELECT 1 FROM programs WHERE id = $1", [P.b])).toBe(0);
        expect(await count(db, "SELECT 1 FROM cohorts WHERE id = $1", [C.b])).toBe(0);
        expect(
          (await db.query("UPDATE programs SET name = 'x' WHERE id = $1", [P.b])).rowCount,
        ).toBe(0);
      });
    });
  });

  // ------------------------------------------------- cross-organization relationships

  describe("records cannot be connected across organizations", () => {
    const insertCohort = (orgId: string, programId: string, by = A_USERS.coordinator.id) =>
      `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, created_by_user_id)
       VALUES ('${orgId}', '${programId}', 'Cross ${randomUUID().slice(0, 4)}', '2027-01-01', '2027-02-01', '${by}')`;

    it("a cohort in A cannot use B's program (two-column foreign key: 23503)", async () => {
      await asApp(coordA, async (db) => {
        expect((await attempt(db, insertCohort(A.id, P.b)))?.code).toBe("23503");
      });
    });

    it("a cohort or program for another organization than the context: 42501", async () => {
      await asApp(coordA, async (db) => {
        expect((await attempt(db, insertCohort(B.id, P.b)))?.code).toBe("42501");
        const error = await attempt(
          db,
          "INSERT INTO programs (organization_id, name, created_by_user_id) VALUES ($1, 'X', $2)",
          [B.id, A_USERS.coordinator.id],
        );
        expect(error?.code).toBe("42501");
      });
    });

    it("created_by_user_id must be the caller", async () => {
      await asApp(coordA, async (db) => {
        expect((await attempt(db, insertCohort(A.id, P.a, A_USERS.owner.id)))?.code).toBe("42501");
      });
    });

    it.each([
      ["programs", "organization_id", "B"],
      ["programs", "created_by_user_id", "U"],
      ["cohorts", "organization_id", "B"],
      ["cohorts", "program_id", "PB"],
      ["cohorts", "created_by_user_id", "U"],
    ])("%s.%s cannot be changed (no UPDATE privilege)", async (table, column, value) => {
      const v = { B: B.id, U: A_USERS.owner.id, PB: P.b }[value];
      const id = table === "programs" ? P.a : C.a;
      await asApp(coordA, async (db) => {
        const error = await attempt(db, `UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [
          id,
          v,
        ]);
        expect(error?.code).toBe("42501");
      });
    });

    it.each(["programs", "cohorts"])("%s cannot be deleted by anyone in the app", async (table) => {
      await asApp(inA(A_USERS.owner), async (db) => {
        expect(
          (await attempt(db, `DELETE FROM ${table} WHERE organization_id = $1`, [A.id]))?.code,
        ).toBe("42501");
      });
    });

    it("the app role has exactly the approved privileges", async () => {
      const privileges = async (table: string) => {
        const { rows } = await admin.query(
          `SELECT p AS privilege, has_table_privilege('credentialtrack_app', $1, p) AS ok
             FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`,
          [`public.${table}`],
        );
        const columns = await admin.query(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1
              AND has_column_privilege('credentialtrack_app', 'public.' || $1, column_name, 'UPDATE')
            ORDER BY column_name`,
          [table],
        );
        return {
          table: rows.filter((r) => r.ok).map((r) => r.privilege),
          updatableColumns: columns.rows.map((r) => r.column_name),
        };
      };
      expect(await privileges("programs")).toEqual({
        table: ["SELECT", "INSERT"],
        // Stage 11.4 (0028): the two certificate settings; Stage 13.1 (0047): the assessor.
        updatableColumns: [
          "assessor_user_id",
          "certificate_title",
          "certificate_validity_months",
          "code",
          "description",
          "name",
          "status",
        ],
      });
      expect(await privileges("cohorts")).toEqual({
        table: ["SELECT", "INSERT"],
        updatableColumns: ["end_date", "name", "start_date", "status"],
      });
    });
  });

  // -------------------------------------------------------------- database rules

  describe("constraints", () => {
    const newProgram = (db: pg.PoolClient, name: string, code: string | null = null) =>
      attempt(
        db,
        "INSERT INTO programs (organization_id, name, code, created_by_user_id) VALUES ($1, $2, $3, $4)",
        [A.id, name, code, A_USERS.coordinator.id],
      );

    it("program names and codes are unique per organization, ignoring case", async () => {
      await asApp(coordA, async (db) => {
        expect((await newProgram(db, "AGED CARE"))?.code).toBe("23505"); // vs "Aged Care"
        expect(await newProgram(db, "Disability Support", "CHC33021")).toBeNull();
        expect((await newProgram(db, "Something Else", "chc33021"))?.code).toBe("23505");
        // Programs without a code never collide.
        expect(await newProgram(db, "No Code 1")).toBeNull();
        expect(await newProgram(db, "No Code 2")).toBeNull();
      });
      // The same name in another organization is fine (fixture "Aged Care" exists in A and B).
      await asApp({ userId: B_COORD.id, orgId: B.id }, async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO programs (organization_id, name, code, created_by_user_id) VALUES ($1, 'Disability Support', 'CHC33021', $2)",
            [B.id, B_COORD.id],
          ),
        ).toBeNull();
      });
    });

    it("cohort names are unique per program, ignoring case", async () => {
      await asApp(coordA, async (db) => {
        const add = (programId: string, name: string) =>
          attempt(
            db,
            `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, created_by_user_id)
             VALUES ($1, $2, $3, '2027-01-01', '2027-02-01', $4)`,
            [A.id, programId, name, A_USERS.coordinator.id],
          );
        expect((await add(P.a, "MARCH INTAKE"))?.code).toBe("23505"); // vs "March intake"
        await db.query("UPDATE programs SET status = 'active' WHERE id = $1", [P.aArchived]);
        expect(await add(P.aArchived, "March intake")).toBeNull(); // other program: fine
      });
    });

    it.each([
      ["blank name", "   ", null, /programs_name_valid/],
      ["control character", "Line\nbreak", null, /programs_name_valid/],
      ["name over 200", "x".repeat(201), null, /programs_name_valid/],
      ["blank code", "Valid", "  ", /programs_code_valid/],
    ])("programs reject %s", async (_label, name, code, constraint) => {
      await asApp(coordA, async (db) => {
        const error = await newProgram(db, name, code);
        expect(error?.code).toBe("23514");
        expect(error?.message).toMatch(constraint);
      });
    });

    it("cohort end date cannot be before the start date", async () => {
      await asApp(coordA, async (db) => {
        const error = await attempt(
          db,
          `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, created_by_user_id)
           VALUES ($1, $2, 'Backwards', '2027-05-01', '2027-04-30', $3)`,
          [A.id, P.a, A_USERS.coordinator.id],
        );
        expect(error?.code).toBe("23514");
        expect(error?.message).toMatch(/cohorts_dates_ordered/);
      });
    });

    it("timestamps are set by the database", async () => {
      await asApp(coordA, async (db) => {
        const { rows } = await db.query(
          `INSERT INTO programs (organization_id, name, created_by_user_id, created_at, updated_at)
           VALUES ($1, 'Timestamps', $2, '2000-01-01', '2000-01-01') RETURNING created_at, updated_at`,
          [A.id, A_USERS.coordinator.id],
        );
        expect(new Date(rows[0].created_at).getFullYear()).toBeGreaterThan(2000);
        expect(new Date(rows[0].updated_at).getFullYear()).toBeGreaterThan(2000);
      });
    });
  });

  describe("cohort status rules (database guard)", () => {
    /** Independent statement of the approved rules. */
    const EXPECTED: Record<string, string[]> = {
      planned: ["active", "cancelled"],
      active: ["completed", "cancelled"],
      completed: [],
      cancelled: [],
    };
    const STATUSES = ["planned", "active", "completed", "cancelled"];
    /** Path from 'planned' to each status using allowed steps. */
    const PATH: Record<string, string[]> = {
      planned: [],
      active: ["active"],
      completed: ["active", "completed"],
      cancelled: ["cancelled"],
    };

    it("the service uses exactly the approved transitions", () => {
      expect(COHORT_TRANSITIONS).toEqual(EXPECTED);
    });

    const pairs = STATUSES.flatMap((from) =>
      STATUSES.filter((to) => to !== from).map((to) => [from, to]),
    );
    it.each(pairs)("%s -> %s", async (from, to) => {
      await asApp(coordA, async (db) => {
        const { rows } = await db.query(
          `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, created_by_user_id)
           VALUES ($1, $2, $3, '2027-01-01', '2027-02-01', $4) RETURNING id`,
          [A.id, P.a, `T ${from}-${to}`, A_USERS.coordinator.id],
        );
        const id = rows[0].id;
        for (const step of PATH[from]) {
          await db.query("UPDATE cohorts SET status = $2 WHERE id = $1", [id, step]);
        }
        const error = await attempt(db, "UPDATE cohorts SET status = $2 WHERE id = $1", [id, to]);
        if (EXPECTED[from].includes(to)) {
          expect(error).toBeNull();
        } else {
          expect(error?.code).toBe("23514");
          expect(error?.message).toMatch(
            from === "completed" || from === "cancelled"
              ? /Completed or cancelled cohorts cannot be changed/
              : /That cohort status change is not allowed/,
          );
        }
      });
    });

    it.each([
      ["planned", null],
      ["active", null],
      ["completed", "A new cohort must start as planned or active"],
      ["cancelled", "A new cohort must start as planned or active"],
    ])("a new cohort may start as %s", async (status, message) => {
      await asApp(coordA, async (db) => {
        const error = await attempt(
          db,
          `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, status, created_by_user_id)
           VALUES ($1, $2, $3, '2027-01-01', '2027-02-01', $4, $5)`,
          [A.id, P.a, `Start ${status}`, status, A_USERS.coordinator.id],
        );
        if (message === null) expect(error).toBeNull();
        else expect(error?.message).toBe(message);
      });
    });

    it.each([
      ["name", "UPDATE cohorts SET name = 'Fixed typo' WHERE id = $1"],
      ["dates", "UPDATE cohorts SET end_date = '2027-12-31' WHERE id = $1"],
    ])("completed and cancelled cohorts are frozen (%s)", async (_label, sql) => {
      await asApp(coordA, async (db) => {
        for (const path of [PATH.completed, PATH.cancelled]) {
          const { rows } = await db.query(
            `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, created_by_user_id)
             VALUES ($1, $2, $3, '2027-01-01', '2027-02-01', $4) RETURNING id`,
            [A.id, P.a, `Frozen ${randomUUID().slice(0, 6)}`, A_USERS.coordinator.id],
          );
          for (const step of path) {
            await db.query("UPDATE cohorts SET status = $2 WHERE id = $1", [rows[0].id, step]);
          }
          const error = await attempt(db, sql, [rows[0].id]);
          expect(error?.message).toBe("Completed or cancelled cohorts cannot be changed");
        }
      });
    });

    it("a planned cohort can be edited without changing its status", async () => {
      await asApp(coordA, async (db) => {
        expect(
          (await db.query("UPDATE cohorts SET name = 'March intake (B)' WHERE id = $1", [C.a]))
            .rowCount,
        ).toBe(1);
      });
    });
  });

  describe("archived programs", () => {
    const addCohort = (db: pg.PoolClient, programId: string) =>
      attempt(
        db,
        `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, created_by_user_id)
         VALUES ($1, $2, $3, '2027-01-01', '2027-02-01', $4)`,
        [A.id, programId, `Arch ${randomUUID().slice(0, 6)}`, A_USERS.coordinator.id],
      );

    it("cannot receive new cohorts; unarchiving allows it again", async () => {
      await asApp(coordA, async (db) => {
        expect((await addCohort(db, P.aArchived))?.message).toBe(
          "Archived programs cannot receive new cohorts",
        );
        await db.query("UPDATE programs SET status = 'active' WHERE id = $1", [P.aArchived]);
        expect(await addCohort(db, P.aArchived)).toBeNull();
      });
    });

    it("existing cohorts stay usable after their program is archived", async () => {
      await asApp(coordA, async (db) => {
        await db.query("UPDATE programs SET status = 'archived' WHERE id = $1", [P.a]);
        expect(await count(db, "SELECT 1 FROM cohorts WHERE id = $1", [C.a])).toBe(1);
        expect(
          (await db.query("UPDATE cohorts SET status = 'active' WHERE id = $1", [C.a])).rowCount,
        ).toBe(1);
      });
    });

    /** A committed transaction as a given user (the race tests need two real connections). */
    async function openTx(ctx: Ctx) {
      const client = await pool.connect();
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [ctx.userId, ctx.orgId],
      );
      return client;
    }

    it("archiving and creating a cohort at the same moment cannot leave a cohort under an archived program", async () => {
      const programId = randomUUID();
      await admin.query(
        "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1, $2, $3, $4)",
        [programId, A.id, `Race ${run}`, A_USERS.owner.id],
      );
      const archiver = await openTx(inA(A_USERS.admin));
      const creator = await openTx(coordA);
      try {
        // 1. The archive happens first and is not yet committed.
        await archiver.query("UPDATE programs SET status = 'archived' WHERE id = $1", [programId]);
        // 2. Creating a cohort must WAIT (the guard locks the program row FOR SHARE)...
        let settled = false;
        const creating = creator
          .query(
            `INSERT INTO cohorts (organization_id, program_id, name, start_date, end_date, created_by_user_id)
             VALUES ($1, $2, 'Racing', '2027-01-01', '2027-02-01', $3)`,
            [A.id, programId, A_USERS.coordinator.id],
          )
          .then(
            () => null,
            (e: { message: string }) => e,
          )
          .finally(() => {
            settled = true;
          });
        await new Promise((r) => setTimeout(r, 300));
        expect(settled).toBe(false);
        // 3. ...and is refused once the archive commits.
        await archiver.query("COMMIT");
        expect((await creating)?.message).toBe("Archived programs cannot receive new cohorts");
        await creator.query("ROLLBACK");
      } finally {
        await archiver.query("ROLLBACK").catch(() => {});
        await creator.query("ROLLBACK").catch(() => {});
        archiver.release();
        creator.release();
      }
      expect(
        (await admin.query("SELECT 1 FROM cohorts WHERE program_id = $1", [programId])).rowCount,
      ).toBe(0);
    });
  });

  // -------------------------------------------------------- organization deletion

  it("deleting an organization removes its programs and cohorts (single cascade path)", async () => {
    await admin.query("BEGIN");
    try {
      await admin.query("DELETE FROM organizations WHERE id = $1", [B.id]);
      const left = async (table: string, orgId: string) =>
        (await admin.query(`SELECT 1 FROM ${table} WHERE organization_id = $1`, [orgId])).rowCount;
      expect(await left("programs", B.id)).toBe(0);
      expect(await left("cohorts", B.id)).toBe(0);
      expect(await left("programs", A.id)).toBeGreaterThan(0); // other organizations untouched
      expect(await left("cohorts", A.id)).toBeGreaterThan(0);
    } finally {
      await admin.query("ROLLBACK");
    }
    expect((await admin.query("SELECT 1 FROM programs WHERE id = $1", [P.b])).rowCount).toBe(1);
  });
});
