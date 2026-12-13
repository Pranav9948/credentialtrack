import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, asApp, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 13.1 (drizzle/0047_program_assessor.sql): a program names its assessor, against the
 * real test database as the restricted app role.
 *
 * Organization A: program P (one practical course C; requirements: C + the trainer's
 * assessment). Cohort K is trained by "trainer"; cohort K2 has no trainer. "assessor" is an
 * assessor who trains no cohort - the one chosen as P's assessor. "spare" is another assessor.
 * Learners l1 (K); l2, l3, l4, l5 (K2). Organization B: "outsider", an assessor of B only.
 */
describe.skipIf(!hasTestDatabase)("program assessor (real database)", () => {
  let programs: typeof import("@/server/training/programs");
  let svc: typeof import("@/server/training/assessment-requests");
  let comp: typeof import("@/server/training/completions");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t131-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T131 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    trainer: mk("trainer"),
    assessor: mk("assessor"),
    spare: mk("spare"),
    l1: mk("l1"),
    l2: mk("l2"),
    l3: mk("l3"),
    l4: mk("l4"),
    l5: mk("l5"),
    outsider: mk("outsider"),
  };
  type Who = keyof typeof U;
  const ROLE: Record<Who, "owner" | "coordinator" | "assessor" | "learner"> = {
    owner: "owner",
    coord: "coordinator",
    trainer: "assessor",
    assessor: "assessor",
    spare: "assessor",
    l1: "learner",
    l2: "learner",
    l3: "learner",
    l4: "learner",
    l5: "learner",
    outsider: "assessor",
  };
  const A = { id: randomUUID(), slug: `t131-${run}-a` };
  const B = { id: randomUUID(), slug: `t131-${run}-b` };
  const [P, C, K, K2] = Array.from({ length: 4 }, () => randomUUID());
  const ENR: Record<string, string> = {};
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({
    user: { id: U[u].id },
    org: { id: u === "outsider" ? B.id : A.id },
    role: ROLE[u],
  });
  /** Who was notified about a request (user labels, sorted). */
  const notified = async (requestId: string) =>
    (
      await q(
        "SELECT user_id FROM notifications WHERE assessment_request_id = $1 AND kind = 'assessment_requested'",
        [requestId],
      )
    ).rows
      .map((r) => (Object.keys(U) as Who[]).find((u) => U[u].id === r.user_id))
      .sort();
  const ask = async (u: Who) => {
    await comp.recordCompletion(actor("coord"), ENR[u], { kind: "course", courseId: C });
    return (await svc.requestAssessment(actor(u), ENR[u])).id;
  };
  const QUESTIONS = { questions: [{ question: "Explain.", marks: 10 }], passMarks: 5 };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    programs = await import("@/server/training/programs");
    svc = await import("@/server/training/assessment-requests");
    comp = await import("@/server/training/completions");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    for (const o of [A, B]) {
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T131',$3)",
        [o.id, o.slug, U.owner.id],
      );
    }
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        u === "outsider" ? B.id : A.id,
        U[u].id,
        ROLE[u],
      ]);
    }
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'Wound care')", [
      P,
      A.id,
    ]);
    await q(
      "INSERT INTO courses (id, organization_id, program_id, name, position, is_practical) VALUES ($1,$2,$3,'Dressing',0,true)",
      [C, A.id, P],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$3,$4,'K', current_date - 30, current_date + 60, 'active'),
              ($2,$3,$4,'K2', current_date - 30, current_date + 60, 'active')`,
      [K, K2, A.id, P],
    );
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const [u, cohort] of [
      ["l1", K],
      ["l2", K2],
      ["l3", K2],
      ["l4", K2],
      ["l5", K2],
    ] as const) {
      ENR[u] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, cohort, U[u].id],
        )
      ).rows[0].id;
    }
    await q("INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)", [
      A.id,
      K,
      U.trainer.id,
    ]);
    await q(
      `INSERT INTO credential_requirements (organization_id, program_id, kind, course_id)
       VALUES ($1,$2,'course',$3)`,
      [A.id, P, C],
    );
    await q(
      "INSERT INTO credential_requirements (organization_id, program_id, kind) VALUES ($1,$2,'pass_assessment')",
      [A.id, P],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id IN ($1, $2)", [A.id, B.id]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t131-${run}-%`]);
    await admin.end();
    await client.closeDb();
  });

  describe("choosing the assessor", () => {
    it("only an active assessor of this organization; a new program can name one", async () => {
      for (const who of ["coord", "l1", "outsider"] as const) {
        await expect(
          programs.createProgram(actor("coord"), {
            name: `Refused ${who} ${run}`,
            assessorUserId: U[who].id,
          }),
          who,
        ).rejects.toMatchObject({
          message: "Only active assessors can be chosen as the program's assessor.",
          fieldErrors: { assessorUserId: expect.any(String) },
        });
      }
      const created = await programs.createProgram(actor("coord"), {
        name: `With assessor ${run}`,
        assessorUserId: U.spare.id,
      });
      expect(created.assessorUserId).toBe(U.spare.id);
      expect((await programs.getProgram(actor("trainer"), created.id)).assessorUserId).toBe(
        U.spare.id,
      );
    });

    it("the database refuses a non-assessor even without the app's check", async () => {
      await asApp({ userId: U.coord.id, orgId: A.id }, async (db) => {
        const err = await attempt(db, "UPDATE programs SET assessor_user_id = $2 WHERE id = $1", [
          P,
          U.l1.id,
        ]);
        expect(err).toMatchObject({
          code: "23514",
          message: "Only active assessors can be chosen as the program's assessor",
        });
      });
      // Assessors and learners cannot change programs at all (RLS: no row is updated).
      for (const who of ["assessor", "l1"] as const) {
        await asApp({ userId: U[who].id, orgId: A.id }, async (db) => {
          const r = await db.query("UPDATE programs SET assessor_user_id = $2 WHERE id = $1", [
            P,
            U[who].id,
          ]);
          expect(r.rowCount, who).toBe(0);
        });
      }
      expect((await programs.getProgram(actor("coord"), P)).assessorUserId).toBeNull();
    });

    it("the options list holds only active assessors of this organization", async () => {
      const options = await programs.listAssessorOptions(actor("coord"));
      expect(options.map((o) => o.userId).sort()).toEqual(
        [U.trainer.id, U.assessor.id, U.spare.id].sort(),
      );
    });
  });

  describe("who is notified and who may assess", () => {
    let first: string;

    it("without a program assessor: the cohort's trainer (K) or else the managers (K2)", async () => {
      first = await ask("l1");
      expect(await notified(first)).toEqual(["trainer"]);
      const second = await ask("l2");
      expect(await notified(second)).toEqual(["coord", "owner"]);
      // The assessor trains no cohort here: they cannot see or answer these requests yet.
      await expect(svc.sendQuestions(actor("assessor"), first, QUESTIONS)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await svc.listAssessmentRequests(actor("assessor"), "all")).toEqual([]);
    });

    it("choosing the assessor notifies them of the requests still waiting; audited", async () => {
      const p = await programs.updateProgram(actor("coord"), P, { assessorUserId: U.assessor.id });
      expect(p.assessorUserId).toBe(U.assessor.id);
      const theirs = (
        await q(
          "SELECT assessment_request_id FROM notifications WHERE user_id = $1 AND kind = 'assessment_requested'",
          [U.assessor.id],
        )
      ).rows.map((r) => r.assessment_request_id);
      expect(theirs).toHaveLength(2);
      expect(theirs).toContain(first);
      const audit = (
        await q(
          `SELECT details FROM audit_events WHERE organization_id = $1 AND target_id = $2
              AND action = 'program.assessor_changed'`,
          [A.id, P],
        )
      ).rows;
      expect(audit.map((a) => a.details)).toEqual([{ from: null, to: U.assessor.id }]);
      // Saving the same assessor again changes nothing and notifies nobody twice.
      await programs.updateProgram(actor("coord"), P, { assessorUserId: U.assessor.id });
      expect(
        (
          await q(
            "SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND kind = 'assessment_requested'",
            [U.assessor.id],
          )
        ).rows[0].n,
      ).toBe(2);
    });

    it("the program's assessor sees every request of the program and can assess any learner", async () => {
      expect((await svc.listAssessmentRequests(actor("assessor"), "all")).length).toBe(2);
      await svc.sendQuestions(actor("assessor"), first, QUESTIONS);
      expect(
        (await q("SELECT status::text FROM assessment_requests WHERE id = $1", [first])).rows[0]
          .status,
      ).toBe("questions_sent");
      // Another assessor who neither trains the cohort nor is the program's assessor: refused.
      await expect(svc.listAssessmentRequests(actor("spare"), "all")).resolves.toEqual([]);
    });

    it("a new request goes ONLY to the program's assessor (not the trainer, not the managers)", async () => {
      const third = await ask("l3");
      expect(await notified(third)).toEqual(["assessor"]);
    });

    it("removed: new requests fall back to the trainers, or else the managers", async () => {
      await programs.updateProgram(actor("coord"), P, { assessorUserId: null });
      expect(await notified(await ask("l4"))).toEqual(["coord", "owner"]);
      // The assessor no longer sees requests of cohorts they do not train.
      expect(await svc.listAssessmentRequests(actor("assessor"), "all")).toEqual([]);
    });

    it("an assessor who is disabled stops counting: managers are notified instead", async () => {
      await programs.updateProgram(actor("coord"), P, { assessorUserId: U.spare.id });
      await q(
        "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
        [A.id, U.spare.id],
      );
      try {
        expect(await notified(await ask("l5"))).toEqual(["coord", "owner"]);
        const options = await programs.listAssessorOptions(actor("coord"));
        expect(options.some((o) => o.userId === U.spare.id)).toBe(false);
      } finally {
        await q(
          "UPDATE memberships SET status = 'active' WHERE organization_id = $1 AND user_id = $2",
          [A.id, U.spare.id],
        );
      }
    });
  });
});
