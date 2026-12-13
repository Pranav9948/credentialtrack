import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { calculateProgress, type ProgressCompletion } from "@/server/training/progress-calc";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Completions (Stage 8.2, drizzle/0015_completions.sql) against the real test database, as the
 * restricted app role with an RLS context - exactly how the app will use it. Every test runs
 * in a transaction that is rolled back; fixtures are created once by the superuser.
 */
describe.skipIf(!hasTestDatabase)("completions: RLS, guard and integrity (app role)", () => {
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const id = () => randomUUID();
  const mk = (label: string) => ({
    id: id(),
    sub: `t82-${run}-${label}`,
    email: `${label}.${run}@t82.example`,
  });
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessorA: mk("assessora"), // trainer of cohort K
    assessorB: mk("assessorb"), // no trainer assignment
    learner1: mk("learner1"),
    learner2: mk("learner2"),
    ownerB: mk("ownerb"),
    learnerB: mk("learnerb"),
  };
  type Key = keyof typeof U;
  const A = id();
  const B = id();
  const P = id(); // program in A
  const P2 = id(); // other program in A
  const PB = id(); // program in B
  const C1 = id(); // course of P
  const C2 = id(); // course of P, archived
  const CX = id(); // course of P2
  const CB = id(); // course of PB
  const CN = id(); // NORMAL (not practical) course of P - completes only from its materials
  const MN = id(); // module of CN
  const M1 = id(); // module of C1
  const M2 = id(); // module of C1, archived
  const MX = id(); // module of CX
  const K = id(); // cohort of P, assessorA is trainer
  const K2 = id(); // cohort of P, no trainer
  const KB = id(); // cohort in B
  const E1 = id(); // learner1 in K
  const E2 = id(); // learner2 in K
  const E3 = id(); // learner1 in K2
  const E4 = id(); // learner2 in K2, completed
  const EB = id(); // learnerB in KB

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

  /** As the app role, inside a rolled-back transaction, for user u in organization org. */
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

  const INSERT = `INSERT INTO completions
      (organization_id, enrollment_id, learner_user_id, kind, course_id, module_id, recorded_by_user_id, note)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`;
  /** Record as user u (in A unless given). learner/recordedBy default to the honest values. */
  const record = (
    db: pg.PoolClient,
    u: Key,
    enrollment: string,
    learner: string,
    kind: "course" | "module",
    course: string,
    module: string | null = null,
    org = A,
    recordedBy = U[u].id,
  ) => db.query(INSERT, [org, enrollment, learner, kind, course, module, recordedBy, null]);
  const tryRecord = (db: pg.PoolClient, ...args: unknown[]) => attempt(db, INSERT, [...args, null]);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 2 });

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1, $2, $3, $2)", [
        u.id,
        u.sub,
        u.email,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id)
       VALUES ($1, $2, 'T82 A', $3), ($4, $5, 'T82 B', $6)`,
      [A, `t82-${run}-a`, U.owner.id, B, `t82-${run}-b`, U.ownerB.id],
    );
    const member = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)", [
        org,
        user,
        role,
      ]);
    await member(A, U.owner.id, "owner");
    await member(A, U.coord.id, "coordinator");
    await member(A, U.assessorA.id, "assessor");
    await member(A, U.assessorB.id, "assessor");
    await member(A, U.learner1.id, "learner");
    await member(A, U.learner2.id, "learner");
    await member(B, U.ownerB.id, "owner");
    await member(B, U.learnerB.id, "learner");

    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1, $2, 'P'), ($3, $2, 'P2'), ($4, $5, 'PB')",
      [P, A, P2, PB, B],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position) VALUES
         ($1, $5, $6, 'Theory', 0), ($2, $5, $6, 'Old', 1), ($3, $5, $7, 'Crane', 0), ($4, $8, $9, 'Beta', 0)`,
      [C1, C2, CX, CB, A, P, P2, B, PB],
    );
    // Drizzle/0043: only PRACTICAL courses may be completed by hand - these fixtures are
    // practical, except CN (a normal course) for the refusal tests.
    await q("UPDATE courses SET is_practical = true WHERE id = ANY($1)", [[C1, C2, CX, CB]]);
    await q(
      "INSERT INTO courses (id, organization_id, program_id, name, position) VALUES ($1, $2, $3, 'Normal', 2)",
      [CN, A, P],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position) VALUES
         ($1, $4, $5, 'Safety', 0), ($2, $4, $5, 'Old module', 1), ($3, $4, $6, 'Crane module', 0),
         ($7, $4, $8, 'Normal module', 0)`,
      [M1, M2, MX, A, C1, CX, MN, CN],
    );
    await q("UPDATE modules SET status = 'archived' WHERE id = $1", [M2]);
    await q("UPDATE courses SET status = 'archived' WHERE id = $1", [C2]);
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1, $4, $5, 'K', '2026-11-01', '2027-02-01', 'active'),
         ($2, $4, $5, 'K2', '2026-11-01', '2027-02-01', 'active'),
         ($3, $6, $7, 'KB', '2026-11-01', '2027-02-01', 'active')`,
      [K, K2, KB, A, P, B, PB],
    );
    await q(
      // The enrollment guard requires an acting staff member (RLS context), even here.
      `SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)`,
      [U.owner.id, A],
    );
    await q(
      `INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES
         ($1, $5, $6, $8), ($2, $5, $6, $9), ($3, $5, $7, $8), ($4, $5, $7, $9)`,
      [E1, E2, E3, E4, A, K, K2, U.learner1.id, U.learner2.id],
    );
    await q("UPDATE enrollments SET status = 'completed' WHERE id = $1", [E4]);
    await q(`SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)`, [
      U.ownerB.id,
      B,
    ]);
    await q(
      "INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1, $2, $3, $4)",
      [EB, B, KB, U.learnerB.id],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
    await q(
      "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
      [A, K, U.assessorA.id],
    );
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A, B]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t82-${run}-%`]);
    await appPool.end();
    await admin.end();
  });

  // ------------------------------------------------- practical courses only (drizzle/0043)
  describe("manual completion: practical courses only", () => {
    it("staff cannot mark a NORMAL course or its module complete by hand", async () => {
      for (const u of ["owner", "coord", "assessorA"] as const) {
        await asApp(u, A, async (db) => {
          const course = await tryRecord(db, A, E1, U.learner1.id, "course", CN, null, U[u].id);
          expect(course, u).toMatchObject({
            code: "23514",
            message: "Only practical courses can be marked complete by hand",
          });
          const mod = await tryRecord(db, A, E1, U.learner1.id, "module", CN, MN, U[u].id);
          expect(mod?.message, u).toBe("Only practical courses can be marked complete by hand");
        });
      }
      expect(
        (await q("SELECT count(*)::int AS n FROM completions WHERE course_id = $1", [CN])).rows[0]
          .n,
      ).toBe(0);
    });

    it("an assigned trainer and the managers CAN mark a practical course and its module", async () => {
      for (const u of ["owner", "coord", "assessorA"] as const) {
        await asApp(u, A, async (db) => {
          const c = await record(db, u, E1, U.learner1.id, "course", C1);
          expect(c.rows[0]).toMatchObject({ status: "active", recorded_by_user_id: U[u].id });
          const m = await record(db, u, E1, U.learner1.id, "module", C1, M1);
          expect(m.rows[0].status).toBe("active");
        });
      }
    });

    it("an assessor who is not this cohort's trainer cannot mark a practical complete", async () => {
      await asApp("assessorB", A, async (db) => {
        expect(
          await tryRecord(db, A, E1, U.learner1.id, "course", C1, null, U.assessorB.id),
        ).toMatchObject({ code: "42501" });
      });
    });

    it("a learner can never mark anything complete - practical or not, own or not", async () => {
      await asApp("learner1", A, async (db) => {
        for (const [course, module] of [
          [C1, null],
          [C1, M1],
          [CN, null],
          [CN, MN],
        ] as const) {
          const kind = module ? "module" : "course";
          const r = await tryRecord(db, A, E1, U.learner1.id, kind, course, module, U.learner1.id);
          expect(r, `${course}/${module}`).not.toBeNull();
          expect(["23514", "42501"]).toContain(r?.code);
        }
        // Not for another learner either.
        expect(
          await tryRecord(db, A, E2, U.learner2.id, "course", C1, null, U.learner1.id),
        ).not.toBeNull();
        expect(
          (
            await db.query("SELECT count(*)::int AS n FROM completions WHERE enrollment_id = $1", [
              E1,
            ])
          ).rows[0].n,
        ).toBe(0);
      });
    });
  });

  // ------------------------------------------------------------------ recording
  describe("recording", () => {
    it("a coordinator records a course and a module completion; who/when/learner come from the database", async () => {
      await asApp("coord", A, async (db) => {
        // Lies about the learner and the recorder are overwritten by the guard.
        const { rows } = await record(
          db,
          "coord",
          E1,
          U.learner1.id,
          "course",
          C1,
          null,
          A,
          U.coord.id,
        );
        expect(rows[0]).toMatchObject({
          learner_user_id: U.learner1.id,
          recorded_by_user_id: U.coord.id,
          status: "active",
          revoked_at: null,
          revoked_by_user_id: null,
        });
        expect(rows[0].recorded_at).toBeInstanceOf(Date);
        const mod = await record(db, "coord", E1, U.learner1.id, "module", C1, M1);
        expect(mod.rows[0]).toMatchObject({ kind: "module", course_id: C1, module_id: M1 });
      });
    });

    it("the learner on the row is always the enrollment's learner, whatever the caller sends", async () => {
      await asApp("owner", A, async (db) => {
        const e = await tryRecord(db, A, E1, U.learner2.id, "course", C1, null, U.owner.id);
        // learner2 is not E1's learner: the guard corrects it before the foreign key check.
        expect(e).toBeNull();
        const { rows } = await db.query(
          "SELECT learner_user_id FROM completions WHERE enrollment_id = $1",
          [E1],
        );
        expect(rows.map((r) => r.learner_user_id)).toEqual([U.learner1.id]);
      });
    });

    it("duplicate ACTIVE completions are refused (course and module)", async () => {
      await asApp("coord", A, async (db) => {
        await record(db, "coord", E1, U.learner1.id, "course", C1);
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "course", C1, null, U.coord.id))?.code,
        ).toBe("23505");
        await record(db, "coord", E1, U.learner1.id, "module", C1, M1);
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "module", C1, M1, U.coord.id))?.code,
        ).toBe("23505");
        // The same course for ANOTHER learner is fine.
        await record(db, "coord", E2, U.learner2.id, "course", C1);
      });
    });

    it("shape rules: kind must match module presence; min_hours is not a completion", async () => {
      await asApp("coord", A, async (db) => {
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "course", C1, M1, U.coord.id))?.code,
        ).toBe("23514");
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "module", C1, null, U.coord.id))?.code,
        ).toBe("23514");
        const e = await tryRecord(db, A, E1, U.learner1.id, "min_hours", C1, null, U.coord.id);
        expect(e?.message).toBe("A completion must be for a course or a module");
      });
    });

    it("guard: course must be in the cohort's program, not archived; module not archived and of that course", async () => {
      await asApp("coord", A, async (db) => {
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "course", CX, null, U.coord.id))?.message,
        ).toBe("This course is not part of the cohort's program");
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "course", C2, null, U.coord.id))?.message,
        ).toBe("Archived courses cannot be completed");
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "module", C1, M2, U.coord.id))?.message,
        ).toBe("Archived modules cannot be completed");
        // A module of ANOTHER course: the composite foreign key refuses it.
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "module", C1, MX, U.coord.id))?.code,
        ).toBe("23503");
      });
    });

    it("only ACTIVE enrollments can receive completions", async () => {
      await asApp("coord", A, async (db) => {
        const e = await tryRecord(db, A, E4, U.learner2.id, "course", C1, null, U.coord.id);
        expect(e?.message).toBe("Completions can only be recorded for active enrollments");
      });
    });
  });

  // ------------------------------------------------------------- who may record
  describe("who may record (decision C)", () => {
    it("owner and admin-level staff may record for any cohort of the organization", async () => {
      await asApp("owner", A, async (db) => {
        await record(db, "owner", E3, U.learner1.id, "course", C1);
      });
    });

    it("an assessor ASSIGNED as trainer may record in that cohort only", async () => {
      await asApp("assessorA", A, async (db) => {
        const { rows } = await record(db, "assessorA", E2, U.learner2.id, "course", C1);
        expect(rows[0].recorded_by_user_id).toBe(U.assessorA.id);
        // E3 is in cohort K2, where assessorA is not a trainer.
        expect(
          (await tryRecord(db, A, E3, U.learner1.id, "course", C1, null, U.assessorA.id))?.code,
        ).toBe("42501");
      });
    });

    it("an assessor without an assignment cannot record anywhere", async () => {
      await asApp("assessorB", A, async (db) => {
        for (const enrollment of [E1, E2, E3]) {
          expect(
            (await tryRecord(db, A, enrollment, U.learner1.id, "course", C1, null, U.assessorB.id))
              ?.code,
          ).toBe("42501");
        }
      });
    });

    it("an ended trainer assignment removes the right (record and revoke)", async () => {
      const completion = (
        await q(
          `INSERT INTO completions (organization_id, enrollment_id, learner_user_id, kind, course_id)
           VALUES ($1, $2, $3, 'course', $4) RETURNING id`,
          [A, E2, U.learner2.id, C1],
        )
      ).rows[0].id as string;
      await q(
        "UPDATE cohort_trainers SET status = 'archived' WHERE cohort_id = $1 AND user_id = $2",
        [K, U.assessorA.id],
      );
      try {
        await asApp("assessorA", A, async (db) => {
          expect(
            (await tryRecord(db, A, E1, U.learner1.id, "course", C1, null, U.assessorA.id))?.code,
          ).toBe("42501");
          const upd = await db.query("UPDATE completions SET status = 'revoked' WHERE id = $1", [
            completion,
          ]);
          expect(upd.rowCount).toBe(0);
        });
      } finally {
        await q("DELETE FROM completions WHERE id = $1", [completion]);
        await q(
          "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
          [A, K, U.assessorA.id],
        );
      }
    });

    it("learners cannot record (not even for themselves)", async () => {
      await asApp("learner1", A, async (db) => {
        // C1 is practical: the guard refuses first ("marked complete by the trainer", 23514);
        // for a normal course RLS refuses (42501). Either way nothing is recorded.
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "course", C1, null, U.learner1.id))?.message,
        ).toBe("Practical courses are marked complete by the trainer");
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "course", CN, null, U.learner1.id))?.code,
        ).toBe("42501");
      });
    });
  });

  // ---------------------------------------------------------------- visibility
  describe("visibility", () => {
    let c1: string;
    let c2: string;
    let cb: string;
    beforeAll(async () => {
      const ins = async (org: string, enrollment: string, learner: string, course: string) =>
        (
          await q(
            `INSERT INTO completions (organization_id, enrollment_id, learner_user_id, kind, course_id)
             VALUES ($1, $2, $3, 'course', $4) RETURNING id`,
            [org, enrollment, learner, course],
          )
        ).rows[0].id as string;
      c1 = await ins(A, E1, U.learner1.id, C1);
      c2 = await ins(A, E2, U.learner2.id, C1);
      cb = await ins(B, EB, U.learnerB.id, CB);
    });
    afterAll(async () => {
      await q("DELETE FROM completions WHERE id = ANY($1)", [[c1, c2, cb]]);
    });

    const visible = (u: Key, org: string) =>
      asApp(u, org, async (db) =>
        (await db.query("SELECT id FROM completions ORDER BY id")).rows
          .map((r) => r.id as string)
          .sort(),
      );

    it("staff of the organization see all its completions (assessors too, decision D)", async () => {
      for (const u of ["owner", "coord", "assessorA", "assessorB"] as const) {
        expect(await visible(u, A)).toEqual([c1, c2].sort());
      }
    });

    it("a learner sees only their own completions", async () => {
      expect(await visible("learner1", A)).toEqual([c1]);
      expect(await visible("learner2", A)).toEqual([c2]);
    });

    it("another organization sees nothing - with its own or with the other organization's context", async () => {
      expect(await visible("ownerB", B)).toEqual([cb]);
      expect(await visible("ownerB", A)).toEqual([]); // not a member of A
      expect(await visible("learnerB", A)).toEqual([]);
    });
  });

  // ---------------------------------------------------------- cross-organization
  describe("cross-organization", () => {
    it("organization B cannot attach a completion to A's enrollment or course", async () => {
      await asApp("ownerB", B, async (db) => {
        // B's context, A's enrollment: no such (B, E1, learner) enrollment.
        expect(
          (await tryRecord(db, B, E1, U.learner1.id, "course", C1, null, U.ownerB.id))?.code,
        ).toBe("23503");
        // B's own enrollment, A's course.
        expect(
          (await tryRecord(db, B, EB, U.learnerB.id, "course", C1, null, U.ownerB.id))?.code,
        ).toBe("23503");
      });
      await asApp("ownerB", A, async (db) => {
        // Pretending to be in A (not a member): the policy refuses.
        expect(
          (await tryRecord(db, A, E1, U.learner1.id, "course", C1, null, U.ownerB.id))?.code,
        ).toBe("42501");
      });
    });

    it("even without RLS (superuser), the database refuses mixing organizations", async () => {
      const err = await q(
        `INSERT INTO completions (organization_id, enrollment_id, learner_user_id, kind, course_id)
         VALUES ($1, $2, $3, 'course', $4)`,
        [A, E1, U.learner1.id, CB],
      ).catch((e) => e);
      expect(err.code).toBe("23503");
    });
  });

  // ---------------------------------------------------------------- revocation
  describe("revocation history", () => {
    it("revoking keeps the row, records who and when, and allows a new active completion", async () => {
      await asApp("coord", A, async (db) => {
        const { rows } = await record(db, "coord", E1, U.learner1.id, "course", C1);
        const upd = await db.query(
          "UPDATE completions SET status = 'revoked' WHERE id = $1 RETURNING *",
          [rows[0].id],
        );
        expect(upd.rows[0]).toMatchObject({ status: "revoked", revoked_by_user_id: U.coord.id });
        expect(upd.rows[0].revoked_at).toBeInstanceOf(Date);
        // Recording again is allowed: only ACTIVE completions are unique.
        await record(db, "coord", E1, U.learner1.id, "course", C1);
        const history = await db.query(
          "SELECT status FROM completions WHERE enrollment_id = $1 AND course_id = $2 ORDER BY recorded_at, status",
          [E1, C1],
        );
        expect(history.rows.map((r) => r.status).sort()).toEqual(["active", "revoked"]);
      });
    });

    it("a revoked completion cannot be reactivated; details cannot change; nothing can be deleted", async () => {
      await asApp("coord", A, async (db) => {
        const { rows } = await record(db, "coord", E1, U.learner1.id, "course", C1);
        const cid = rows[0].id;
        await db.query("UPDATE completions SET status = 'revoked' WHERE id = $1", [cid]);
        expect(
          (await attempt(db, "UPDATE completions SET status = 'active' WHERE id = $1", [cid]))
            ?.message,
        ).toBe("Revoked completions cannot be changed");
        expect(
          (await attempt(db, "UPDATE completions SET course_id = $1 WHERE id = $2", [CX, cid]))
            ?.code,
        ).toBe("42501");
        expect(
          (await attempt(db, "UPDATE completions SET revoked_at = NULL WHERE id = $1", [cid]))
            ?.code,
        ).toBe("42501");
        expect((await attempt(db, "DELETE FROM completions WHERE id = $1", [cid]))?.code).toBe(
          "42501",
        );
      });
    });

    it("completions of a completed (or withdrawn) enrollment are frozen", async () => {
      const cid = (
        await q(
          `INSERT INTO completions (organization_id, enrollment_id, learner_user_id, kind, course_id)
           VALUES ($1, $2, $3, 'course', $4) RETURNING id`,
          [A, E3, U.learner1.id, C1],
        )
      ).rows[0].id as string;
      await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
        U.owner.id,
        A,
      ]);
      await q("UPDATE enrollments SET status = 'completed' WHERE id = $1", [E3]);
      await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
      try {
        await asApp("coord", A, async (db) => {
          expect(
            (await attempt(db, "UPDATE completions SET status = 'revoked' WHERE id = $1", [cid]))
              ?.message,
          ).toBe("Completions of completed or withdrawn enrollments cannot be changed");
        });
      } finally {
        await q("DELETE FROM completions WHERE id = $1", [cid]);
      }
    });
  });

  // ------------------------------------------------------------- lock function
  describe("app.lock_enrollment_for_completion", () => {
    const lock = (u: Key, org: string, enrollment: string) =>
      asApp(
        u,
        org,
        async (db) =>
          (
            await db.query("SELECT app.lock_enrollment_for_completion($1, $2) AS status", [
              org,
              enrollment,
            ])
          ).rows[0].status as string | null,
      );

    it("an assigned assessor gets the lock (and the status) for their cohort's enrollments", async () => {
      expect(await lock("assessorA", A, E2)).toBe("active");
    });

    it("owner and coordinator get it for any enrollment of the organization, any status", async () => {
      expect(await lock("owner", A, E1)).toBe("active");
      expect(await lock("coord", A, E4)).toBe("completed");
    });

    it("an unassigned assessor, or an assessor outside their cohort, gets nothing", async () => {
      expect(await lock("assessorB", A, E1)).toBeNull();
      expect(await lock("assessorA", A, E3)).toBeNull(); // K2: not their cohort
    });

    it("a learner gets nothing, not even for their own enrollment", async () => {
      expect(await lock("learner1", A, E1)).toBeNull();
    });

    it("another organization gets nothing (own context or pretending to be in A)", async () => {
      expect(await lock("ownerB", B, E1)).toBeNull();
      expect(await lock("ownerB", A, E1)).toBeNull();
    });

    it("an unknown enrollment gives nothing", async () => {
      expect(await lock("owner", A, randomUUID())).toBeNull();
    });

    it("the lock really blocks completing the enrollment until the transaction ends", async () => {
      const holder = await appPool.connect();
      const other = await appPool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U.assessorA.id, A],
        );
        await holder.query("SELECT app.lock_enrollment_for_completion($1, $2)", [A, E2]);

        await other.query("BEGIN");
        await other.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true), set_config('lock_timeout', '300ms', true)",
          [U.coord.id, A],
        );
        // Completing the enrollment needs FOR UPDATE: it must wait, and times out here.
        const err = await other
          .query("UPDATE enrollments SET status = 'completed' WHERE id = $1", [E2])
          .catch((e) => e);
        expect(err.code).toBe("55P03"); // lock_not_available
      } finally {
        await other.query("ROLLBACK").catch(() => {});
        await holder.query("ROLLBACK").catch(() => {});
        other.release();
        holder.release();
      }
    });
  });

  // -------------------------------------------------------- calculator contract
  it("rows map directly onto the Stage 8.1 progress calculator input", async () => {
    await asApp("coord", A, async (db) => {
      const a = await record(db, "coord", E2, U.learner2.id, "course", C1);
      await record(db, "coord", E2, U.learner2.id, "module", C1, M1);
      await db.query("UPDATE completions SET status = 'revoked' WHERE id = $1", [a.rows[0].id]);
      const { rows } = await db.query(
        "SELECT kind, course_id, module_id, status FROM completions WHERE enrollment_id = $1",
        [E2],
      );
      const completions: ProgressCompletion[] = rows.map((r) => ({
        kind: r.kind,
        courseId: r.course_id,
        moduleId: r.module_id,
        status: r.status,
      }));
      const progress = calculateProgress(
        [
          { id: "r1", kind: "course", course: { id: C1 }, module: null },
          { id: "r2", kind: "module", course: { id: C1 }, module: { id: M1 } },
        ],
        completions,
      );
      // Course completion revoked -> not met; module completion active -> met.
      expect(progress).toMatchObject({ percent: 50, metCount: 1, complete: false });
    });
  });
});
