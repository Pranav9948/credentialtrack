import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantAnswer, QuestionStore } from "@/server/assistant/answer";
import type { AssistantModel, ModelReply } from "@/server/assistant/model";
import { SENSITIVE, TRAINING_TEXT } from "../assistant/sensitive-questions";
import { TEST_DB, acquireAssistantQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 14.5: the answer engine end to end on the real test database, as the restricted app role:
 * askAssistant() -> answerQuestion() -> the database store -> the functions of 0059 and row-level
 * security. The model is a fake (the test model or a scripted one): no network, no AWS. All
 * people, organizations and texts are invented. Rows are committed, because every step of a
 * question has its own transaction; the file holds the assistant queue lock and removes its
 * organizations and people at the end.
 */
const GLOVES = "When must gloves be changed?";
const OXYGEN = "Where are oxygen cylinders kept?";
const STERILE = "How is the sterile pack opened?";
const CATHETER = "When are catheter bags emptied?";
const SUCTION = "How often is suction tubing replaced?";

const TEXT = {
  a1: TRAINING_TEXT,
  a2: "Sterile dressing changes need a clean field. Open the sterile pack on a dry surface.",
  a3: "Archived note: oxygen cylinders are kept upright in a chained rack.",
  a4: "Draft note: catheter bags are emptied when two thirds full.",
  a5: "Retired course: suction tubing is replaced every day.",
  b1: "Gloves are changed after every patient contact in the bravo ward. Oxygen cylinders are kept upright in a chained rack.",
};
/** Words of the questions and the material: none of them may reach a log line or a log row. */
const PRIVATE_WORDS = [
  "gloves",
  "oxygen",
  "cylinders",
  "sterile",
  "catheter",
  "suction",
  "soap",
  "patients",
  "bravo",
  "kowalski",
  "insulin",
  "hepatitis",
  "Infection control guide",
  "Wound care",
];

/** Stage 14.6: every result after the model was asked carries the rebuilt question. */
const sent = <T extends object>(answer: T) => ({
  ...answer,
  asked: expect.stringMatching(/\?$/),
  leftOut: expect.any(Array),
});

describe.skipIf(!hasTestDatabase)("assistant answer engine (real database)", () => {
  let ask: typeof import("@/server/assistant/ask");
  let testModel: AssistantModel;
  let client: typeof import("@/server/db/client");
  let logs: typeof import("@/server/log/logger");
  let admin: pg.Client;
  let release: (() => Promise<void>) | undefined;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t145-${run}-${label}`,
    email: `${label}.${run}@t145.example`,
    name: `T145 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    coordinator: mk("coordinator"),
    assessor: mk("assessor"),
    learner: mk("learner"), // enrolled in program 1 of A
    outsider: mk("outsider"), // learner of A without an enrollment
    withdrawn: mk("withdrawn"), // learner of A, enrollment withdrawn
    both: mk("both"), // learner of A and of B, enrolled in both
    busy: mk("busy"), // learner of A, for the limit tests
    bOwner: mk("bowner"),
    stranger: mk("stranger"), // member of nothing
  };
  type Key = keyof typeof U;
  const org = (label: string) => ({
    id: randomUUID(),
    slug: `t145-${run}-${label}`,
    p1: randomUUID(),
    p2: randomUUID(),
    c1: randomUUID(),
    c2: randomUUID(),
    cRetired: randomUUID(),
    cohort1: randomUUID(),
  });
  const A = org("a");
  const B = org("b");
  type Org = typeof A;
  const M = {
    a1: randomUUID(),
    a2: randomUUID(),
    a3: randomUUID(),
    a4: randomUUID(),
    a5: randomUUID(),
    b1: randomUUID(),
  };

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  async function force(...statements: [string, unknown[]][]) {
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    try {
      for (const [sql, params] of statements) await q(sql, params);
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }
  const actor = (u: Key, o: Org = A) => ({ user: { id: U[u].id }, org: { id: o.id } });
  const setEnabled = (o: Org, on: boolean) =>
    force([
      `INSERT INTO assistant_settings (organization_id, enabled) VALUES ($1, $2)
       ON CONFLICT (organization_id) DO UPDATE SET enabled = EXCLUDED.enabled`,
      [o.id, on],
    ]);
  const rows = async (o: Org = A) =>
    (
      await q("SELECT * FROM assistant_requests WHERE organization_id = $1 ORDER BY asked_at", [
        o.id,
      ])
    ).rows;
  const counted = async (u: Key) =>
    Number(
      (await q("SELECT count(*) AS n FROM assistant_requests WHERE user_id = $1", [U[u].id]))
        .rows[0].n,
    );

  /** The fake model that records what it was given. */
  function recording(reply?: (input: Parameters<AssistantModel["ask"]>[0]) => Promise<ModelReply>) {
    const seen: Parameters<AssistantModel["ask"]>[0][] = [];
    const model: AssistantModel = {
      name: "test-model",
      ask: vi.fn(async (input, signal) => {
        seen.push(input);
        return reply ? reply(input) : testModel.ask(input, signal);
      }),
    };
    return { model, seen };
  }
  /** One question through the whole engine, with every log line it wrote. */
  async function asks(
    u: Key,
    o: Org,
    question: string,
    options: Parameters<typeof ask.askAssistant>[2] = {},
  ) {
    const model = "model" in options ? options.model : recording().model;
    const captured = await logs.captureLogs(() =>
      ask.askAssistant(actor(u, o), question, { ...options, model }),
    );
    // Whatever happened: no question, answer, source text or title in the log.
    const text = captured.text.toLowerCase();
    expect(text).not.toContain(question.toLowerCase());
    for (const word of PRIVATE_WORDS) expect(text, word).not.toContain(word.toLowerCase());
    for (const t of Object.values(TEXT)) expect(text).not.toContain(t.slice(0, 30).toLowerCase());
    return { answer: captured.result, lines: captured.lines };
  }
  const answered = (a: AssistantAnswer) => {
    if (a.kind !== "answer") throw new Error(`expected an answer, got ${a.kind}`);
    return a;
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    release = await acquireAssistantQueueLock();
    ask = await import("@/server/assistant/ask");
    testModel = (await import("@/server/assistant/test-model")).testModel;
    client = await import("@/server/db/client");
    logs = await import("@/server/log/logger");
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
    for (const [o, creator] of [
      [A, U.owner.id],
      [B, U.bOwner.id],
    ] as const) {
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [o.id, o.slug, "T145", creator],
      );
      await force(
        [
          `INSERT INTO programs (id, organization_id, name, status)
           VALUES ($1,$3,'Program one','active'), ($2,$3,'Program two','active')`,
          [o.p1, o.p2, o.id],
        ],
        [
          `INSERT INTO courses (id, organization_id, program_id, name, position, status)
           VALUES ($1,$4,$5,'Course one',1,'active'), ($2,$4,$6,'Course two',1,'active'),
                  ($3,$4,$5,'Retired course',2,'archived')`,
          [o.c1, o.c2, o.cRetired, o.id, o.p1, o.p2],
        ],
        [
          `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
           VALUES ($1,$2,$3,'Cohort one',current_date - 30, current_date + 30,'active')`,
          [o.cohort1, o.id, o.p1],
        ],
      );
    }
    const add = (o: Org, u: Key, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        U[u].id,
        role,
      ]);
    await add(A, "owner", "owner");
    await add(A, "coordinator", "coordinator");
    await add(A, "assessor", "assessor");
    for (const u of ["learner", "outsider", "withdrawn", "both", "busy"] as const) {
      await add(A, u, "learner");
    }
    await add(B, "bOwner", "owner");
    await add(B, "both", "learner");
    const enrol = (o: Org, u: Key, withdrawn = false) =>
      force([
        withdrawn
          ? `INSERT INTO enrollments (organization_id, cohort_id, user_id, status, withdrawn_at,
                                      withdrawal_reason) VALUES ($1,$2,$3,'withdrawn',now(),'staff')`
          : "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)",
        [o.id, o.cohort1, U[u].id],
      ]);
    for (const u of ["learner", "both", "busy"] as const) await enrol(A, u);
    await enrol(A, "withdrawn", true);
    await enrol(B, "both");

    /** A material, its approval in the given state, and its text as one piece. */
    async function material(
      o: Org,
      id: string,
      program: string,
      course: string,
      title: string,
      text: string,
      { status = "available", state = "ready", page = 3 } = {},
    ) {
      await force(
        [
          `INSERT INTO materials (id, organization_id, program_id, course_id, title, file_name,
                                  mime_type, size_bytes, storage_key, status, sha256)
           VALUES ($1,$2,$3,$4,$5,'guide.pdf','application/pdf',1000,$6,$7,$8)`,
          [id, o.id, program, course, title, `${o.id}/${id}`, status, "a".repeat(64)],
        ],
        [
          `INSERT INTO assistant_materials (organization_id, material_id, approved_by_user_id,
                                            status, chunk_count, failure_code, finished_at)
           VALUES ($1,$2,$3,$4::text,
                   CASE WHEN $4::text = 'ready' THEN 1 END,
                   CASE WHEN $4::text = 'failed' THEN 'internal' END, now())`,
          [o.id, id, U.owner.id, state],
        ],
        [
          `INSERT INTO assistant_chunks (organization_id, material_id, position, page, content)
           VALUES ($1,$2,1,$3,$4)`,
          [o.id, id, page, text],
        ],
      );
    }
    await material(A, M.a1, A.p1, A.c1, "Infection control guide", TEXT.a1);
    await material(A, M.a2, A.p2, A.c2, "Wound care", TEXT.a2, { page: 1 });
    await material(A, M.a3, A.p1, A.c1, "Old note", TEXT.a3, { status: "archived" });
    await material(A, M.a4, A.p1, A.c1, "Draft note", TEXT.a4, { state: "failed" });
    await material(A, M.a5, A.p1, A.cRetired, "Retired note", TEXT.a5);
    await material(B, M.b1, B.p1, B.c1, "Bravo ward guide", TEXT.b1, { page: 7 });
  }, 120_000);

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM assistant_requests WHERE user_id = ANY($1)", [
      Object.values(U).map((u) => u.id),
    ]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t145-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
    await release?.();
  });

  beforeEach(async () => {
    await q("DELETE FROM assistant_requests WHERE user_id = ANY($1) OR organization_id = ANY($2)", [
      Object.values(U).map((u) => u.id),
      [A.id, B.id],
    ]);
    await setEnabled(A, true);
    await setEnabled(B, true);
    vi.restoreAllMocks();
  });

  describe("off by default and without a model", () => {
    it("an organization without settings is off: nothing is counted, the model is not asked", async () => {
      await q("DELETE FROM assistant_settings WHERE organization_id = $1", [A.id]);
      const { model } = recording();
      const { answer } = await asks("learner", A, GLOVES, { model });
      expect(answer).toEqual({ kind: "disabled" });
      expect(model.ask).not.toHaveBeenCalled();
      expect(await rows()).toEqual([]);
      const status = await ask.getAssistantStatus(actor("learner"));
      expect(status).toMatchObject({ enabled: false, questionsLeft: 0 });
    });

    it("switched off: disabled, nothing counted", async () => {
      await setEnabled(A, false);
      const { model } = recording();
      expect((await asks("owner", A, GLOVES, { model })).answer).toEqual({ kind: "disabled" });
      expect(model.ask).not.toHaveBeenCalled();
      expect(await rows()).toEqual([]);
    });

    it("no model configured (ASSISTANT_MODEL empty): unavailable, nothing counted", async () => {
      const before = process.env.ASSISTANT_MODEL;
      process.env.ASSISTANT_MODEL = "";
      try {
        const { answer } = await asks("learner", A, GLOVES, { model: undefined });
        expect(answer).toEqual({ kind: "unavailable" });
      } finally {
        if (before === undefined) delete process.env.ASSISTANT_MODEL;
        else process.env.ASSISTANT_MODEL = before;
      }
      expect(await rows()).toEqual([]);
    });

    it("wrong model settings: unavailable, logged without values, nothing counted", async () => {
      const before = process.env.ASSISTANT_MODEL;
      process.env.ASSISTANT_MODEL = "something-else";
      try {
        const { answer, lines } = await asks("learner", A, GLOVES, { model: undefined });
        expect(answer).toEqual({ kind: "unavailable" });
        expect(lines.map((l) => l.msg)).toEqual(["Assistant: model settings are wrong"]);
        expect(JSON.stringify(lines)).not.toContain("something-else");
      } finally {
        if (before === undefined) delete process.env.ASSISTANT_MODEL;
        else process.env.ASSISTANT_MODEL = before;
      }
      expect(await rows()).toEqual([]);
    });

    it("input that is no question is refused before it is counted", async () => {
      const { model } = recording();
      for (const bad of [undefined, null, 42, "", "   ", "a".repeat(601), ["x"]]) {
        await expect(ask.askAssistant(actor("learner"), bad, { model })).rejects.toMatchObject({
          name: "ValidationError",
        });
      }
      expect(model.ask).not.toHaveBeenCalled();
      expect(await rows()).toEqual([]);
    });
  });

  describe("answers and their sources", () => {
    it("an enrolled learner gets an answer from approved text, with the real source", async () => {
      const { model, seen } = recording();
      const a = answered((await asks("learner", A, GLOVES, { model })).answer);
      expect(a.sources).toEqual([
        { materialId: M.a1, title: "Infection control guide", page: 3, unit: "page" },
      ]);
      expect(a.statements.length).toBeGreaterThan(0);
      for (const s of a.statements) {
        expect(TEXT.a1).toContain(s.quote);
        expect(s.source).toBe(0);
      }
      // The model got the screened question and approved text only: no title, id or person.
      expect(seen).toHaveLength(1);
      expect(seen[0].question).toBe(a.asked);
      expect(seen[0].sources).toEqual([{ ref: "S1", text: TEXT.a1 }]);
      const sent = JSON.stringify(seen[0]);
      for (const hidden of [
        "Infection control guide",
        M.a1,
        A.id,
        U.learner.id,
        U.learner.email,
        U.learner.name,
      ]) {
        expect(sent).not.toContain(hidden);
      }
      const [row] = await rows();
      expect(row).toMatchObject({
        user_id: U.learner.id,
        result: "answered",
        reason: null,
        source_count: 1,
        model: "test-model",
      });
    });

    it("the title shown is the current one from the database, never one from the model", async () => {
      await force(["UPDATE materials SET title = 'Renamed guide' WHERE id = $1", [M.a1]]);
      try {
        const a = answered((await asks("learner", A, GLOVES)).answer);
        expect(a.sources).toEqual([
          { materialId: M.a1, title: "Renamed guide", page: 3, unit: "page" },
        ]);
      } finally {
        await force([
          "UPDATE materials SET title = 'Infection control guide' WHERE id = $1",
          [M.a1],
        ]);
      }
    });

    const scripted = (statements: { text: string; source: string; quote: string }[]) =>
      recording(async () => ({ kind: "answer", statements, inputTokens: 10, outputTokens: 5 }));

    it.each([
      [
        "an invented source",
        [{ text: "Change gloves.", source: "S4", quote: "Change gloves between patients." }],
      ],
      [
        "an invented quote",
        [{ text: "Gloves last a day.", source: "S1", quote: "Gloves can be used all day long." }],
      ],
      [
        "a changed number",
        [
          {
            text: "Wash for 30 seconds.",
            source: "S1",
            quote: "Wash your hands with soap for 20 seconds.",
          },
        ],
      ],
      [
        "one good and one invented statement",
        [
          { text: "Change gloves.", source: "S1", quote: "Change gloves between patients." },
          { text: "Gloves are optional.", source: "S1", quote: "gloves are optional" },
        ],
      ],
    ])("%s rejects the whole answer, shown as not found", async (_, statements) => {
      const { model } = scripted(statements);
      const { answer } = await asks("learner", A, GLOVES, { model });
      expect(answer).toEqual(sent({ kind: "not_found" }));
      const [row] = await rows();
      expect(row).toMatchObject({
        result: "refused",
        reason: "unsupported_answer",
        source_count: 0,
        input_tokens: 10,
        output_tokens: 5,
      });
    });

    it("a correct scripted answer keeps its quote and gets the source from the database", async () => {
      const quote = "Change gloves between patients.";
      const { model } = scripted([
        { text: "Change gloves between patients.", source: "S1", quote },
      ]);
      const a = answered((await asks("learner", A, GLOVES, { model })).answer);
      expect(a.statements).toEqual([{ text: quote, quote, source: 0 }]);
      expect(a.sources).toEqual([
        { materialId: M.a1, title: "Infection control guide", page: 3, unit: "page" },
      ]);
    });

    it("an answer that claims a certificate is refused", async () => {
      const quote = "Change gloves between patients.";
      const { model } = scripted([
        { text: "You are certified to change gloves between patients.", source: "S1", quote },
      ]);
      const { answer } = await asks("learner", A, GLOVES, { model });
      expect(answer).toMatchObject({ kind: "refused" });
      expect((await rows())[0]).toMatchObject({ result: "refused", reason: "credential_claim" });
    });
  });

  describe("only material this person may open", () => {
    it("staff get approved material of every program; a learner only of their own", async () => {
      const staff = answered((await asks("coordinator", A, STERILE)).answer);
      expect(staff.sources).toEqual([
        { materialId: M.a2, title: "Wound care", page: 1, unit: "page" },
      ]);
      expect(answered((await asks("assessor", A, STERILE)).answer).sources[0].materialId).toBe(
        M.a2,
      );

      const { model, seen } = recording();
      expect((await asks("learner", A, STERILE, { model })).answer).toEqual({ kind: "not_found" });
      expect(model.ask).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
      expect((await rows()).at(-1)).toMatchObject({ result: "not_found", source_count: 0 });
    });

    it.each([["outsider"], ["withdrawn"]] as const)(
      "a learner %s gets nothing, not even from a program of the organization",
      async (u) => {
        const { model } = recording();
        expect((await asks(u, A, GLOVES, { model })).answer).toEqual({ kind: "not_found" });
        expect(model.ask).not.toHaveBeenCalled();
        expect(await counted(u)).toBe(1);
      },
    );

    it.each([
      ["an archived material", OXYGEN],
      ["a material whose reading failed", CATHETER],
      ["a material of an archived course", SUCTION],
    ])("%s is never used, not even for staff", async (_, question) => {
      for (const u of ["owner", "coordinator", "learner"] as const) {
        const { model } = recording();
        expect((await asks(u, A, question, { model })).answer, u).toEqual({ kind: "not_found" });
        expect(model.ask).not.toHaveBeenCalled();
      }
    });

    it("a withdrawn approval removes the text from answers at once", async () => {
      const saved = (await q("SELECT * FROM assistant_chunks WHERE material_id = $1", [M.a1]))
        .rows[0];
      // With the triggers on: the pieces go with the approval (foreign key, ON DELETE CASCADE).
      await q("DELETE FROM assistant_materials WHERE material_id = $1", [M.a1]);
      expect(
        (await q("SELECT 1 FROM assistant_chunks WHERE material_id = $1", [M.a1])).rowCount,
      ).toBe(0);
      try {
        expect((await asks("learner", A, GLOVES)).answer).toEqual({ kind: "not_found" });
      } finally {
        await force(
          [
            `INSERT INTO assistant_materials (organization_id, material_id, approved_by_user_id,
                                              status, chunk_count, finished_at)
             VALUES ($1,$2,$3,'ready',1,now())`,
            [A.id, M.a1, U.owner.id],
          ],
          [
            `INSERT INTO assistant_chunks (organization_id, material_id, position, page, content)
             VALUES ($1,$2,1,$3,$4)`,
            [A.id, M.a1, saved.page, saved.content],
          ],
        );
      }
      expect(answered((await asks("learner", A, GLOVES)).answer).sources[0].materialId).toBe(M.a1);
    });
  });

  describe("organizations are separate", () => {
    it("the same person sees only the material of the organization they ask in", async () => {
      const inA = answered((await asks("both", A, GLOVES)).answer);
      expect(inA.sources.map((s) => s.materialId)).toEqual([M.a1]);
      const inB = answered((await asks("both", B, GLOVES)).answer);
      expect(inB.sources).toEqual([
        { materialId: M.b1, title: "Bravo ward guide", page: 7, unit: "page" },
      ]);
      for (const s of inB.statements) expect(TEXT.b1).toContain(s.quote);

      // B's oxygen text is never an answer in A (A's own is archived).
      const { model } = recording();
      expect((await asks("both", A, OXYGEN, { model })).answer).toEqual({ kind: "not_found" });
      expect(model.ask).not.toHaveBeenCalled();
      expect(answered((await asks("both", B, OXYGEN)).answer).sources[0].materialId).toBe(M.b1);
    });

    it("a forged actor (organization of which the person is no member) is refused by the database", async () => {
      const { model } = recording();
      for (const [u, o] of [
        ["learner", B],
        ["stranger", A],
        ["stranger", B],
      ] as const) {
        expect((await asks(u, o, GLOVES, { model })).answer, `${u}`).toEqual({ kind: "disabled" });
        expect((await ask.getAssistantStatus(actor(u, o))).enabled).toBe(false);
      }
      expect(model.ask).not.toHaveBeenCalled();
      expect([...(await rows(A)), ...(await rows(B))]).toEqual([]);
    });

    it("a question of one person cannot be used by another person or organization", async () => {
      const store = ask.databaseQuestionStore(actor("learner", A));
      const started = await store.start();
      if (started.outcome !== "ok") throw new Error(started.outcome);
      const words = "gloves change";
      expect((await store.search(started.requestId, words)).length).toBeGreaterThan(0);
      for (const [u, o] of [
        ["coordinator", A],
        ["both", A],
        ["both", B],
        ["bOwner", B],
      ] as const) {
        const other = ask.databaseQuestionStore(actor(u, o));
        expect(await other.search(started.requestId, words), u).toEqual([]);
        await expect(
          other.finish(started.requestId, { result: "not_found", sourceCount: 0 }),
        ).rejects.toThrow("Result not saved");
      }
      await store.finish(started.requestId, { result: "not_found", sourceCount: 0 });
      // Finished: it cannot be searched or finished again.
      expect(await store.search(started.requestId, words)).toEqual([]);
      await expect(
        store.finish(started.requestId, { result: "not_found", sourceCount: 0 }),
      ).rejects.toThrow("Result not saved");
    });

    it("the search writes out the organization filter of the application (defence in depth)", async () => {
      const spy = vi.spyOn(pg.Client.prototype, "query");
      await asks("learner", A, GLOVES);
      const texts = spy.mock.calls
        .map((c) => (typeof c[0] === "string" ? c[0] : ((c[0] as { text?: string })?.text ?? "")))
        .filter((t) => t.includes("app.assistant_search"));
      expect(texts).toHaveLength(1);
      expect(texts[0]).toMatch(/JOIN materials m ON m\.id = s\.material_id/);
      expect(texts[0]).toMatch(/m\.organization_id = \$\d+::uuid/);
    });
  });

  describe("questions that are not answered", () => {
    it.each([
      [
        "a diagnosis",
        "Do I have diabetes if I fall?",
        ["medical_advice", "patient_data", "personal_data"],
      ],
      ["a treatment", "Which medicine should I give for chest pain?", ["medical_advice"]],
      ["a certificate", "Am I certified in hand hygiene?", ["credential_claim"]],
      ["a person", "How should Tomasz Nowak wash hands?", ["personal_data", "not_checkable"]],
      ["not a question in plain text", "<script>alert(1)</script>", ["not_checkable"]],
    ])("%s is refused, counted, and never sent to the model", async (_, question, reasons) => {
      const { model } = recording();
      const { answer } = await asks("learner", A, question, { model });
      expect(answer.kind).toBe("refused");
      expect(model.ask).not.toHaveBeenCalled();
      const [row] = await rows();
      expect(row.result).toBe("refused");
      expect(reasons).toContain(row.reason);
    });

    it("a question the material does not cover: not found, the model is not asked", async () => {
      const { model } = recording();
      expect(
        (await asks("learner", A, "What is the capital city of Peru?", { model })).answer,
      ).toMatchObject({ kind: expect.stringMatching(/^(not_found|refused)$/) });
      expect(model.ask).not.toHaveBeenCalled();
    });

    it("the model saying the text has no answer is shown as not found", async () => {
      const { model } = recording(async () => ({ kind: "not_found" }));
      expect((await asks("learner", A, GLOVES, { model })).answer).toEqual(
        sent({ kind: "not_found" }),
      );
      expect((await rows())[0]).toMatchObject({ result: "not_found", source_count: 0 });
    });

    it("every sensitive question of the test set: refused or not found, never sent, no text kept", async () => {
      const { model } = recording();
      const questions = Object.values(SENSITIVE).flat();
      for (const [i, question] of questions.entries()) {
        // Spread over people so the daily limit does not end the loop.
        await q("DELETE FROM assistant_requests WHERE organization_id = $1", [A.id]);
        const u = (["learner", "coordinator", "owner"] as const)[i % 3];
        const { answer } = await asks(u, A, question, { model });
        expect(["refused", "not_found"], question).toContain(answer.kind);
      }
      expect(model.ask).not.toHaveBeenCalled();
    }, 60_000);
  });

  describe("privacy screening", () => {
    it("the model gets a rebuilt question, never the original sentence", async () => {
      const original = "Hello, please tell me when gloves must be changed?";
      const { model, seen } = recording();
      const { answer } = await asks("learner", A, original, { model });
      const a = answered(answer);
      expect(seen).toHaveLength(1);
      expect(seen[0].question).not.toBe(original);
      expect(seen[0].question).toBe(a.asked);
      for (const word of ["hello", "please", "me"]) {
        expect(seen[0].question.toLowerCase().split(/\W+/)).not.toContain(word);
      }
      expect(a.leftOut).toEqual(expect.arrayContaining(["hello", "please", "me"]));
    });

    it("nothing of the question, answer or text is saved in the database", async () => {
      await asks("learner", A, GLOVES);
      await asks("learner", A, "How should Tomasz Nowak wash hands?");
      const saved = await q(
        `SELECT (SELECT json_agg(r) FROM assistant_requests r WHERE organization_id = $1)::text
             || coalesce((SELECT json_agg(e) FROM audit_events e
                           WHERE organization_id = $1 AND action LIKE 'assistant.question%')::text, '')
             AS text`,
        [A.id],
      );
      const text = (saved.rows[0].text as string).toLowerCase();
      for (const word of [...PRIVATE_WORDS, "tomasz", "nowak", "wash", "change"]) {
        expect(text, word).not.toContain(word.toLowerCase());
      }
      // The log table holds only codes, numbers and ids.
      const columns = (
        await q(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'assistant_requests' ORDER BY 1`,
        )
      ).rows.map((r) => r.column_name);
      expect(columns).toEqual([
        "asked_at",
        "duration_ms",
        "id",
        "input_tokens",
        "model",
        "organization_id",
        "output_tokens",
        "reason",
        "result",
        "source_count",
        "user_id",
      ]);
    });
  });

  describe("daily limits (A5)", () => {
    it("20 per person: every started question counts, also refused ones; the 21st is refused", async () => {
      const { model } = recording();
      for (let i = 0; i < 10; i++) await asks("busy", A, GLOVES, { model });
      for (let i = 0; i < 10; i++)
        await asks("busy", A, "Am I certified in hand hygiene?", { model });
      expect(await counted("busy")).toBe(20);
      expect((await ask.getAssistantStatus(actor("busy"))).questionsLeft).toBe(0);
      const { answer } = await asks("busy", A, GLOVES, { model });
      expect(answer).toEqual({ kind: "limit", scope: "user" });
      expect(await counted("busy")).toBe(20);
      expect(model.ask).toHaveBeenCalledTimes(10);
      // Others in the same organization can still ask.
      expect((await asks("learner", A, GLOVES)).answer.kind).toBe("answer");
    }, 60_000);

    it("the person limit is global: questions in another organization count too", async () => {
      await q(
        "INSERT INTO assistant_requests (organization_id, user_id) SELECT $1, $2 FROM generate_series(1, 19)",
        [B.id, U.both.id],
      );
      expect((await ask.getAssistantStatus(actor("both", A))).questionsLeft).toBe(1);
      expect((await asks("both", A, GLOVES)).answer.kind).toBe("answer");
      expect((await asks("both", A, GLOVES)).answer).toEqual({ kind: "limit", scope: "user" });
      expect((await asks("both", B, GLOVES)).answer).toEqual({ kind: "limit", scope: "user" });
    });

    it("the day is the UTC day: questions before UTC midnight do not count", async () => {
      await q(
        `INSERT INTO assistant_requests (organization_id, user_id, asked_at)
         SELECT $1, $2, (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 second'
           FROM generate_series(1, 20)`,
        [A.id, U.busy.id],
      );
      const status = await ask.getAssistantStatus(actor("busy"));
      expect(status.questionsLeft).toBe(20);
      const now = new Date();
      expect(status.resetsAt.toISOString()).toBe(
        new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
        ).toISOString(),
      );
      expect((await asks("busy", A, GLOVES)).answer.kind).toBe("answer");
    });

    it("500 per organization", async () => {
      await q(
        "INSERT INTO assistant_requests (organization_id, user_id) SELECT $1, NULL FROM generate_series(1, 499)",
        [A.id],
      );
      expect((await asks("learner", A, GLOVES)).answer.kind).toBe("answer");
      expect((await asks("coordinator", A, GLOVES)).answer).toEqual({
        kind: "limit",
        scope: "organization",
      });
      expect((await ask.getAssistantStatus(actor("owner"))).questionsLeft).toBe(0);
      // Another organization is not affected.
      expect((await asks("bOwner", B, GLOVES)).answer.kind).toBe("answer");
    });

    it("one person, 30 questions at the same moment in two organizations: exactly 20 start", async () => {
      const { model } = recording();
      const answers = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          ask.askAssistant(actor("both", i % 2 ? A : B), GLOVES, { model }),
        ),
      );
      const limited = answers.filter((a) => a.kind === "limit");
      expect(limited).toHaveLength(10);
      expect(limited.every((a) => a.kind === "limit" && a.scope === "user")).toBe(true);
      expect(answers.filter((a) => a.kind === "answer")).toHaveLength(20);
      expect(await counted("both")).toBe(20);
      expect(model.ask).toHaveBeenCalledTimes(20);
    }, 60_000);

    it("several people, 12 questions at once, 3 left for the organization: exactly 3 start", async () => {
      await q(
        "INSERT INTO assistant_requests (organization_id, user_id) SELECT $1, NULL FROM generate_series(1, 497)",
        [A.id],
      );
      const people = ["owner", "coordinator", "assessor", "learner"] as const;
      const answers = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          ask.askAssistant(actor(people[i % 4]), GLOVES, {
            model: recording().model,
          }),
        ),
      );
      expect(answers.filter((a) => a.kind === "limit")).toHaveLength(9);
      expect((await rows()).length).toBe(500);
    }, 60_000);
  });

  describe("failures", () => {
    const failing = (error: Error) =>
      recording(async () => {
        throw error;
      });

    it("the model fails: unavailable, counted as failed, only the kind of error is logged", async () => {
      const error = new Error(`Bedrock said: ${GLOVES} ${TEXT.a1}`);
      const { model } = failing(error);
      const { answer, lines } = await asks("learner", A, GLOVES, { model });
      expect(answer).toEqual(sent({ kind: "unavailable" }));
      expect((await rows())[0]).toMatchObject({
        result: "failed",
        reason: "model_unavailable",
        model: "test-model",
        source_count: 0,
      });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ reason: "model_unavailable", errorName: "Error" });
      expect(Object.keys(lines[0]).sort()).toEqual(
        ["errorName", "level", "msg", "reason", "requestId", "service", "time"].sort(),
      );
    });

    it("an error with a made-up name is logged as Error", async () => {
      const error = new Error("x");
      error.name = "Gloves must be changed between patients";
      const { lines } = await asks("learner", A, GLOVES, { model: failing(error).model });
      expect(lines[0].errorName).toBe("Error");
    });

    it("the model takes too long: unavailable, counted as model_timeout", async () => {
      const model: AssistantModel = {
        name: "test-model",
        ask: (_, signal) =>
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
      };
      const { answer } = await asks("learner", A, GLOVES, { model, timeoutMs: 100 });
      expect(answer).toEqual(sent({ kind: "unavailable" }));
      expect((await rows())[0]).toMatchObject({ result: "failed", reason: "model_timeout" });
    });

    it("a reply in the wrong form: unavailable, counted as invalid_reply", async () => {
      const { model } = recording(async () => ({ kind: "invalid" }));
      expect((await asks("learner", A, GLOVES, { model })).answer).toEqual(
        sent({ kind: "unavailable" }),
      );
      expect((await rows())[0]).toMatchObject({ result: "failed", reason: "invalid_reply" });
    });

    it("the model refuses: refused, counted as model_refused", async () => {
      const { model } = recording(async () => ({ kind: "refused" }));
      expect((await asks("learner", A, GLOVES, { model })).answer).toEqual(
        sent({
          kind: "refused",
          reason: "other",
        }),
      );
      expect((await rows())[0]).toMatchObject({ result: "refused", reason: "model_refused" });
    });

    it("the search fails in the database: unavailable, counted as search_failed, no words logged", async () => {
      const real = ask.databaseQuestionStore(actor("learner"));
      const store: QuestionStore = {
        ...real,
        // 600 characters: the database refuses (22023), and its error carries the parameters.
        search: (id) => real.search(id, "gloves ".repeat(100)),
      };
      const { model } = recording();
      const { answer, lines } = await asks("learner", A, GLOVES, { model, store });
      expect(answer).toEqual({ kind: "unavailable" });
      expect(model.ask).not.toHaveBeenCalled();
      expect((await rows())[0]).toMatchObject({ result: "failed", reason: "search_failed" });
      expect(lines.map((l) => l.msg)).toEqual(["Assistant: search failed"]);
    });

    it("the result cannot be saved: the person still gets the answer, the question stays counted", async () => {
      const real = ask.databaseQuestionStore(actor("learner"));
      const store: QuestionStore = {
        ...real,
        async finish(id, result) {
          await real.finish(id, { result: "not_found", sourceCount: 0 }); // somebody was faster
          await real.finish(id, result);
        },
      };
      const { answer, lines } = await asks("learner", A, GLOVES, { store });
      expect(answer.kind).toBe("answer");
      expect(lines.map((l) => l.msg)).toEqual(["Assistant: result not saved"]);
      expect(await counted("learner")).toBe(1);
    });

    it("the database cannot start the question: unavailable, the error text is not logged", async () => {
      const store: QuestionStore = {
        start: async () => {
          throw new Error(`connection refused while asking ${GLOVES}`);
        },
        search: async () => [],
        finish: async () => undefined,
      };
      const { model } = recording();
      const { answer, lines } = await asks("learner", A, GLOVES, { model, store });
      expect(answer).toEqual({ kind: "unavailable" });
      expect(model.ask).not.toHaveBeenCalled();
      expect(lines.map((l) => l.msg)).toEqual(["Assistant: question not started"]);
    });

    it("a held limit lock ends after 5 seconds with unavailable; nothing is counted", async () => {
      const blocker = new pg.Client({ connectionString: TEST_DB.admin });
      await blocker.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('credentialtrack.assistant.organization:' || $1::text, 0))",
          [A.id],
        );
        const t = Date.now();
        const { answer, lines } = await asks("learner", A, GLOVES);
        expect(answer).toEqual({ kind: "unavailable" });
        expect(Date.now() - t).toBeGreaterThanOrEqual(4_500);
        expect(lines.map((l) => l.msg)).toEqual(["Assistant: question not started"]);
      } finally {
        await blocker.end();
      }
      expect(await rows()).toEqual([]);
      expect((await asks("learner", A, GLOVES)).answer.kind).toBe("answer");
    }, 30_000);

    it("the question is counted before the model works, and no lock is held meanwhile", async () => {
      let letGo!: () => void;
      const waiting = new Promise<void>((resolve) => (letGo = resolve));
      let started!: () => void;
      const asked = new Promise<void>((resolve) => (started = resolve));
      const slow: AssistantModel = {
        name: "test-model",
        async ask(input, signal) {
          started();
          await waiting;
          return testModel.ask(input, signal);
        },
      };
      const first = ask.askAssistant(actor("learner"), GLOVES, { model: slow });
      await asked;
      // Counted already, result still open.
      expect(await rows()).toMatchObject([{ user_id: U.learner.id, result: null }]);
      // Another person of the same organization is not blocked by the limit locks.
      const t = Date.now();
      expect((await asks("coordinator", A, GLOVES)).answer.kind).toBe("answer");
      expect(Date.now() - t).toBeLessThan(4_000);
      letGo();
      expect((await first).kind).toBe("answer");
      expect((await rows()).map((r) => r.result)).toEqual(["answered", "answered"]);
    }, 30_000);
  });

  /**
   * Stage 14.7: the real Bedrock adapter with a simulated client (a fake `send`). The whole path
   * runs on the test database; nothing leaves this computer.
   */
  describe("Amazon Bedrock, simulated", () => {
    const ID = "au.anthropic.claude-haiku-5-5";
    type Steps = (Error | "answer" | object)[];
    async function bedrockModel(...steps: Steps) {
      const { createBedrockModel } = await import("@/server/assistant/bedrock-model");
      const bodies: { question: string; sources: { ref: string; text: string }[] }[] = [];
      const send = vi.fn(
        async (command: { input: { messages?: { content?: { text?: string }[] }[] } }) => {
          const body = JSON.parse(command.input.messages?.[0].content?.[0].text ?? "{}");
          bodies.push(body);
          const next = steps.shift() ?? "answer";
          if (next instanceof Error) throw next;
          if (next !== "answer") return next;
          // Answers like the test model, but in the form Bedrock returns.
          const r = await testModel.ask(body, new AbortController().signal);
          const json =
            r.kind === "answer"
              ? { result: "answer", statements: r.statements }
              : { result: "not_found" };
          return {
            stopReason: "end_turn",
            output: { message: { content: [{ text: JSON.stringify(json) }] } },
            usage: { inputTokens: 321, outputTokens: 45 },
          };
        },
      );
      const model = createBedrockModel(ID, { send } as never, { retryDelayMs: 1 });
      return { model, send, bodies };
    }
    const awsError = (name: string, status: number) =>
      Object.assign(new Error(`${name}: ${GLOVES} ${TEXT.a1}`), {
        name,
        $metadata: { httpStatusCode: status },
      });

    it("sends only the rebuilt question and approved text of this organization; saves tokens, no text", async () => {
      const b = await bedrockModel();
      const { answer } = await asks("learner", A, GLOVES, { model: b.model });
      const a = answered(answer);
      expect(a.sources.map((s) => s.title)).toEqual(["Infection control guide"]);
      expect(b.send).toHaveBeenCalledTimes(1);
      const body = b.bodies[0];
      expect(body.question).toBe(a.asked);
      expect(Object.keys(body).sort()).toEqual(["question", "sources"]);
      const approved = [TEXT.a1, TEXT.a2];
      for (const piece of body.sources) {
        expect(Object.keys(piece).sort()).toEqual(["ref", "text"]);
        expect(approved.some((t) => t.includes(piece.text))).toBe(true);
      }
      const all = JSON.stringify(b.bodies);
      for (const hidden of [
        TEXT.b1,
        TEXT.a3,
        TEXT.a4,
        TEXT.a5,
        "Infection control guide",
        A.id,
        B.id,
        M.a1,
        U.learner.id,
        U.learner.email,
      ]) {
        expect(all).not.toContain(hidden);
      }
      expect((await rows())[0]).toMatchObject({
        result: "answered",
        model: ID,
        input_tokens: 321,
        output_tokens: 45,
      });
      expect(JSON.stringify(await rows())).not.toMatch(/gloves|soap|patients/i);
    });

    it("a repeated short problem: one repeat, then unavailable, counted, logged with codes only", async () => {
      const b = await bedrockModel(
        awsError("ThrottlingException", 429),
        awsError("ThrottlingException", 429),
      );
      const { answer, lines } = await asks("learner", A, GLOVES, { model: b.model });
      expect(answer).toEqual(sent({ kind: "unavailable" }));
      expect(b.send).toHaveBeenCalledTimes(2);
      expect(await counted("learner")).toBe(1);
      expect((await rows())[0]).toMatchObject({
        result: "failed",
        reason: "model_unavailable",
        model: ID,
      });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        errorName: "BedrockCallError",
        errorCode: "throttled",
        attempts: 2,
      });
    });

    it("no access or no credentials: no repeat, unavailable", async () => {
      for (const name of ["AccessDeniedException", "CredentialsProviderError"]) {
        const b = await bedrockModel(awsError(name, 403));
        const { answer, lines } = await asks("learner", A, GLOVES, { model: b.model });
        expect(answer).toEqual(sent({ kind: "unavailable" }));
        expect(b.send).toHaveBeenCalledTimes(1);
        expect(lines[0].errorCode).toMatch(/^(access_denied|credentials_missing)$/);
      }
    });

    it("sends nothing when off, for a person without the material, another organization, or a refused question", async () => {
      const b = await bedrockModel();
      await setEnabled(A, false);
      expect((await asks("learner", A, GLOVES, { model: b.model })).answer).toEqual({
        kind: "disabled",
      });
      await setEnabled(A, true);
      expect((await asks("outsider", A, GLOVES, { model: b.model })).answer).toEqual({
        kind: "not_found",
      });
      expect((await asks("bOwner", A, GLOVES, { model: b.model })).answer).toMatchObject({
        kind: "disabled",
      });
      expect(
        (await asks("learner", A, SENSITIVE["patients and health"][0], { model: b.model })).answer,
      ).toMatchObject({
        kind: "refused",
      });
      expect(b.send).not.toHaveBeenCalled();
    });

    it("the daily limit holds with Bedrock failing: 20 counted, the 21st is not sent", async () => {
      const failures = Array.from({ length: 40 }, () =>
        awsError("ServiceUnavailableException", 503),
      );
      const b = await bedrockModel(...failures);
      for (let i = 0; i < 20; i++) {
        expect((await asks("busy", A, GLOVES, { model: b.model })).answer).toMatchObject({
          kind: "unavailable",
        });
      }
      const calls = b.send.mock.calls.length;
      expect(calls).toBe(40);
      expect((await asks("busy", A, GLOVES, { model: b.model })).answer).toEqual({
        kind: "limit",
        scope: "user",
      });
      expect(b.send).toHaveBeenCalledTimes(calls);
      expect(await counted("busy")).toBe(20);
    });
  });
});
