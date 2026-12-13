import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, asApp, hasTestDatabase } from "./test-db";

/**
 * Stage 13 (drizzle/0045 + 0046): trainer-written assessments, against the real test database
 * as the restricted app role.
 *
 * Organization A: program P (practical courses C1, C2; requirements: both courses + the
 * trainer's assessment), cohort K (trainer: "trainer"), cohort K2 (no trainer). Learner and
 * peer are enrolled in K, "loner" in K2. "other" is an assessor who trains no cohort here.
 * Organization B: its owner must see nothing of A.
 */
describe.skipIf(!hasTestDatabase)("trainer-written assessments (real database)", () => {
  let svc: typeof import("@/server/training/assessment-requests");
  let notes: typeof import("@/server/training/notifications");
  let comp: typeof import("@/server/training/completions");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t13-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T13 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    trainer: mk("trainer"),
    other: mk("other"),
    learner: mk("learner"),
    peer: mk("peer"),
    loner: mk("loner"),
    outsider: mk("outsider"),
  };
  type Who = keyof typeof U;
  const ROLE: Record<Who, string> = {
    owner: "owner",
    coord: "coordinator",
    trainer: "assessor",
    other: "assessor",
    learner: "learner",
    peer: "learner",
    loner: "learner",
    outsider: "owner",
  };
  const A = { id: randomUUID(), slug: `t13-${run}-a` };
  const B = { id: randomUUID(), slug: `t13-${run}-b` };
  const [P, C1, C2, K, K2] = Array.from({ length: 5 }, () => randomUUID());
  const ENR: Record<string, string> = {};
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({
    user: { id: U[u].id },
    org: { id: u === "outsider" ? B.id : A.id },
  });
  const complete = (u: Who, course: string) =>
    comp.recordCompletion(actor("trainer"), ENR[u], { kind: "course", courseId: course });
  const notificationsOf = async (u: Who) =>
    (
      await q(
        `SELECT kind::text, title, read_at FROM notifications
          WHERE organization_id = $1 AND user_id = $2 ORDER BY created_at, id`,
        [A.id, U[u].id],
      )
    ).rows;

  let requestId: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/assessment-requests");
    notes = await import("@/server/training/notifications");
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
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T13',$3)",
        [o.id, o.slug, o === A ? U.owner.id : U.outsider.id],
      );
    }
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        u === "outsider" ? B.id : A.id,
        U[u].id,
        ROLE[u],
      ]);
    }
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'Infection control')", [
      P,
      A.id,
    ]);
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position, is_practical) VALUES
       ($1,$3,$4,'Hand hygiene',0,true), ($2,$3,$4,'PPE',1,true)`,
      [C1, C2, A.id, P],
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
      ["learner", K],
      ["peer", K],
      ["loner", K2],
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
      `INSERT INTO credential_requirements (organization_id, program_id, kind, course_id) VALUES
       ($1,$2,'course',$3), ($1,$2,'course',$4)`,
      [A.id, P, C1, C2],
    );
    await q(
      "INSERT INTO credential_requirements (organization_id, program_id, kind) VALUES ($1,$2,'pass_assessment')",
      [A.id, P],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id IN ($1, $2)", [A.id, B.id]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t13-${run}-%`]);
    await admin.end();
    await client.closeDb();
  });

  describe("asking for an assessment", () => {
    it("is refused until every required course is complete", async () => {
      await complete("learner", C1);
      const states = await svc.listMyRequestStates(actor("learner"), [ENR.learner]);
      expect(states[ENR.learner]).toMatchObject({ ready: false, latest: null, passed: false });
      await expect(svc.requestAssessment(actor("learner"), ENR.learner)).rejects.toMatchObject({
        message: "Finish all your courses before asking for an assessment.",
      });
    });

    it("only the learner can ask for their own enrollment", async () => {
      await complete("learner", C2);
      for (const who of ["peer", "trainer", "owner"] as const) {
        await expect(svc.requestAssessment(actor(who), ENR.learner)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
    });

    it("creates the request, an audit event and notifies the cohort's trainer only", async () => {
      expect(
        (await svc.listMyRequestStates(actor("learner"), [ENR.learner]))[ENR.learner].ready,
      ).toBe(true);
      requestId = (await svc.requestAssessment(actor("learner"), ENR.learner)).id;
      const trainerNotes = await notificationsOf("trainer");
      expect(trainerNotes).toEqual([
        expect.objectContaining({
          kind: "assessment_requested",
          title:
            "T13 learner finished the courses of Infection control and asked for an assessment",
        }),
      ]);
      // The cohort has a trainer, so managers and other assessors are not notified.
      expect(await notificationsOf("owner")).toEqual([]);
      expect(await notificationsOf("other")).toEqual([]);
      const audit = await q(
        "SELECT action FROM audit_events WHERE organization_id = $1 AND target_id = $2",
        [A.id, requestId],
      );
      expect(audit.rows.map((r) => r.action)).toEqual(["assessment.requested"]);
    });

    it("cannot be asked twice while one is open", async () => {
      await expect(svc.requestAssessment(actor("learner"), ENR.learner)).rejects.toMatchObject({
        code: "CONFLICT",
      });
    });

    it("without a trainer, the managers are notified", async () => {
      // K2 has no trainer: a coordinator records the practical courses.
      await comp.recordCompletion(actor("coord"), ENR.loner, { kind: "course", courseId: C1 });
      await comp.recordCompletion(actor("coord"), ENR.loner, { kind: "course", courseId: C2 });
      await svc.requestAssessment(actor("loner"), ENR.loner);
      for (const who of ["owner", "coord"] as const) {
        expect((await notificationsOf(who)).map((n) => n.kind)).toEqual(["assessment_requested"]);
      }
      expect((await notificationsOf("trainer")).length).toBe(1); // still only the learner's
    });
  });

  describe("who can see what (RLS)", () => {
    it("the trainer sees requests of their cohort only; managers see all", async () => {
      const mine = await svc.listAssessmentRequests(actor("trainer"), "all");
      expect(mine.map((r) => r.enrollmentId)).toEqual([ENR.learner]);
      expect(mine[0].learner).toMatchObject({ name: "T13 learner", email: U.learner.email });
      const all = await svc.listAssessmentRequests(actor("coord"), "all");
      expect(all.map((r) => r.enrollmentId).sort()).toEqual([ENR.learner, ENR.loner].sort());
      expect(await svc.listAssessmentRequests(actor("other"), "all")).toEqual([]);
      await expect(svc.getAssessmentRequest(actor("other"), requestId)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });

    it("a learner sees only their own requests; another organization sees nothing", async () => {
      expect((await svc.listMyAssessmentRequests(actor("peer"))).length).toBe(0);
      await expect(svc.getMyAssessmentRequest(actor("peer"), requestId)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(svc.getAssessmentRequest(actor("outsider"), requestId)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      // Directly as the app role: no rows at all for the peer or another organization.
      for (const ctx of [
        { userId: U.peer.id, orgId: A.id },
        { userId: U.outsider.id, orgId: B.id },
        { userId: U.outsider.id, orgId: A.id },
      ]) {
        await asApp(ctx, async (db) => {
          const r = await db.query("SELECT count(*)::int AS n FROM assessment_requests");
          expect(r.rows[0].n).toBe(0);
          const n = await db.query("SELECT count(*)::int AS n FROM notifications");
          expect(n.rows[0].n).toBe(0);
        });
      }
    });

    it("the app role cannot write the new tables directly", async () => {
      await asApp({ userId: U.owner.id, orgId: A.id }, async (db) => {
        await expect(
          db.query("UPDATE assessment_requests SET status = 'passed' WHERE id = $1", [requestId]),
        ).rejects.toMatchObject({ code: "42501" });
      });
      await asApp({ userId: U.learner.id, orgId: A.id }, async (db) => {
        await expect(db.query("UPDATE notifications SET read_at = now()")).rejects.toMatchObject({
          code: "42501",
        });
      });
    });
  });

  describe("questions, answers and marks", () => {
    it("rejects invalid questions with clear messages", async () => {
      await expect(
        svc.sendQuestions(actor("trainer"), requestId, { questions: [], passMarks: 1 }),
      ).rejects.toMatchObject({ message: "Add at least one question." });
      await expect(
        svc.sendQuestions(actor("trainer"), requestId, {
          questions: [{ question: "What is PPE?", marks: 5 }],
          passMarks: 6,
        }),
      ).rejects.toMatchObject({ message: "Passing marks cannot be more than the total marks." });
    });

    it("an assessor who does not train the cohort cannot send questions", async () => {
      await expect(
        svc.sendQuestions(actor("other"), requestId, {
          questions: [{ question: "Q", marks: 1 }],
          passMarks: 1,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("the learner cannot answer before the questions are sent", async () => {
      await expect(
        svc.submitAnswers(actor("learner"), requestId, [{ id: randomUUID(), answer: "x" }]),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    });

    it("the trainer sends the questions; the learner is notified", async () => {
      await svc.sendQuestions(actor("trainer"), requestId, {
        questions: [
          { question: "  When should you wash your hands?  ", marks: 6 },
          { question: "Name two kinds of PPE.", marks: 4 },
        ],
        passMarks: 7,
      });
      const mine = await svc.getMyAssessmentRequest(actor("learner"), requestId);
      expect(mine).toMatchObject({ status: "questions_sent", totalMarks: 10, passMarks: 7 });
      expect(mine.questions.map((x) => [x.position, x.question, x.marks])).toEqual([
        [1, "When should you wash your hands?", 6],
        [2, "Name two kinds of PPE.", 4],
      ]);
      expect((await notificationsOf("learner")).map((n) => n.kind)).toEqual([
        "assessment_questions_sent",
      ]);
      await expect(
        svc.sendQuestions(actor("trainer"), requestId, {
          questions: [{ question: "Again", marks: 1 }],
          passMarks: 1,
        }),
      ).rejects.toMatchObject({ message: "The questions for this request were already sent." });
    });

    it("every question must be answered, only by the learner", async () => {
      const { questions } = await svc.getMyAssessmentRequest(actor("learner"), requestId);
      await expect(
        svc.submitAnswers(actor("learner"), requestId, [{ id: questions[0].id, answer: "Often" }]),
      ).rejects.toMatchObject({ message: "Answer every question." });
      await expect(
        svc.submitAnswers(
          actor("peer"),
          requestId,
          questions.map((x) => ({ id: x.id, answer: "Copied" })),
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        svc.markAnswers(actor("trainer"), requestId, {
          marks: questions.map((x) => ({ id: x.id, marks: 1 })),
          feedback: null,
        }),
      ).rejects.toMatchObject({
        message: "This assessment cannot be marked now. It may have been marked already.",
      });
    });

    it("the learner sends the answers; the trainer who sent the questions is notified", async () => {
      const { questions } = await svc.getMyAssessmentRequest(actor("learner"), requestId);
      await svc.submitAnswers(actor("learner"), requestId, [
        { id: questions[0].id, answer: "Before and after touching a patient." },
        { id: questions[1].id, answer: "Gloves and an apron." },
      ]);
      const seen = await svc.getAssessmentRequest(actor("trainer"), requestId);
      expect(seen.status).toBe("submitted");
      expect(seen.questions.map((x) => x.answer)).toEqual([
        "Before and after touching a patient.",
        "Gloves and an apron.",
      ]);
      expect(seen.courses).toEqual({ completed: 2, required: 2 });
      expect((await notificationsOf("trainer")).map((n) => n.kind)).toEqual([
        "assessment_requested",
        "assessment_submitted",
      ]);
    });

    it("marks above a question's worth are refused; the learner cannot mark", async () => {
      const { questions } = await svc.getAssessmentRequest(actor("trainer"), requestId);
      await expect(
        svc.markAnswers(actor("trainer"), requestId, {
          marks: [
            { id: questions[0].id, marks: 7 },
            { id: questions[1].id, marks: 4 },
          ],
          feedback: null,
        }),
      ).rejects.toMatchObject({
        message: "Marks for an answer cannot be more than the question is worth.",
      });
      await expect(
        svc.markAnswers(actor("learner"), requestId, {
          marks: questions.map((x) => ({ id: x.id, marks: x.marks })),
          feedback: null,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("a fail lets the learner ask again", async () => {
      const { questions } = await svc.getAssessmentRequest(actor("trainer"), requestId);
      const result = await svc.markAnswers(actor("trainer"), requestId, {
        marks: [
          { id: questions[0].id, marks: 3 },
          { id: questions[1].id, marks: 3 },
        ],
        feedback: "Review the five moments of hand hygiene.",
      });
      expect(result).toEqual({ passed: false, awardedMarks: 6, certificateId: null });
      const mine = await svc.getMyAssessmentRequest(actor("learner"), requestId);
      expect(mine).toMatchObject({
        status: "failed",
        awardedMarks: 6,
        feedback: "Review the five moments of hand hygiene.",
      });
      expect(mine.questions.map((x) => x.awardedMarks)).toEqual([3, 3]);
      const last = (await notificationsOf("learner")).at(-1);
      expect(last?.title).toContain("6 of 10 marks, not passed yet");
      expect(
        await q("SELECT 1 FROM certificates WHERE enrollment_id = $1", [ENR.learner]),
      ).toMatchObject({
        rowCount: 0,
      });
    });

    it("a pass (partial marks allowed) issues the certificate automatically", async () => {
      requestId = (await svc.requestAssessment(actor("learner"), ENR.learner)).id;
      await svc.sendQuestions(actor("trainer"), requestId, {
        questions: [
          { question: "Q1", marks: 5 },
          { question: "Q2", marks: 5 },
        ],
        passMarks: 7,
      });
      const { questions } = await svc.getMyAssessmentRequest(actor("learner"), requestId);
      await svc.submitAnswers(
        actor("learner"),
        requestId,
        questions.map((x) => ({ id: x.id, answer: `Answer ${x.position}` })),
      );
      const result = await svc.markAnswers(actor("trainer"), requestId, {
        marks: [
          { id: questions[0].id, marks: 5 },
          { id: questions[1].id, marks: 2 },
        ],
        feedback: "",
      });
      expect(result.passed).toBe(true);
      expect(result.awardedMarks).toBe(7);
      expect(result.certificateId).toEqual(expect.any(String));
      const cert = await q(
        "SELECT status::text, issued_by_user_id, learner_user_id FROM certificates WHERE id = $1",
        [result.certificateId],
      );
      expect(cert.rows[0]).toEqual({
        status: "valid",
        issued_by_user_id: U.trainer.id,
        learner_user_id: U.learner.id,
      });
      const mine = await svc.getMyAssessmentRequest(actor("learner"), requestId);
      expect(mine).toMatchObject({ status: "passed", certificateId: result.certificateId });
      expect((await notificationsOf("learner")).at(-1)?.title).toContain(
        "Your certificate is ready to download",
      );
      const state = (await svc.listMyRequestStates(actor("learner"), [ENR.learner]))[ENR.learner];
      expect(state).toMatchObject({ passed: true });
      await expect(svc.requestAssessment(actor("learner"), ENR.learner)).rejects.toMatchObject({
        message: "You have already passed this assessment.",
      });
    });
  });

  describe("notifications", () => {
    it("counts unread, marks one and then all as read - own notifications only", async () => {
      const list = await notes.listNotifications(actor("learner"));
      expect(list.length).toBe(4);
      expect(await notes.countUnreadNotifications(actor("learner"))).toBe(4);
      // Someone else's id changes nothing.
      const trainerList = await notes.listNotifications(actor("trainer"));
      expect(await notes.markNotificationsRead(actor("learner"), [trainerList[0].id])).toBe(0);
      expect(await notes.markNotificationsRead(actor("learner"), [list[0].id])).toBe(1);
      expect(await notes.countUnreadNotifications(actor("learner"))).toBe(3);
      expect(await notes.markNotificationsRead(actor("learner"), null)).toBe(3);
      expect(await notes.countUnreadNotifications(actor("learner"))).toBe(0);
      expect(await notes.countUnreadNotifications(actor("trainer"))).toBeGreaterThan(0);
    });

    it("links learners to their assessment and staff to the request", () => {
      expect(notes.notificationHref("a", { kind: "assessment_marked", requestId: "r1" })).toBe(
        "/org/a/my-assessments/r1",
      );
      expect(notes.notificationHref("a", { kind: "assessment_submitted", requestId: "r1" })).toBe(
        "/org/a/assessment-requests/r1",
      );
    });
  });
});
