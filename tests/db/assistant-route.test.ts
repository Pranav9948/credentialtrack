import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskResponse } from "@/server/assistant/public-answer";
import { SENSITIVE, TRAINING_TEXT } from "../assistant/sensitive-questions";
import { TEST_DB, acquireAssistantQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 14.6: POST /api/v1/orgs/{slug}/assistant/questions end to end: the real route, apiRoute
 * (signed session cookie, same-origin check, active membership), the engine with the TEST model
 * chosen by ASSISTANT_MODEL=test, and the real test database as the restricted app role. All data
 * is invented. `dbDown` simulates a database that cannot be reached (only for the failure tests).
 */
let dbDown = false;
vi.mock("@/server/db/context", async (orig) => {
  const actual = await orig<typeof import("@/server/db/context")>();
  return {
    ...actual,
    withDbContext: ((context, fn, options) => {
      if (dbDown) {
        return Promise.reject(
          Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
            code: "ECONNREFUSED",
          }),
        );
      }
      return actual.withDbContext(context, fn, options);
    }) as typeof actual.withDbContext,
  };
});

const GLOVES = "When must gloves be changed?";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const STERILE = "How is the sterile pack opened?";
const OXYGEN = "Where are oxygen cylinders kept?";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TEXT = {
  a2: "Sterile dressing changes need a clean field. Open the sterile pack on a dry surface.",
  b1: "Gloves are changed after every patient contact in the bravo ward. Oxygen cylinders are kept upright in a chained rack.",
};

describe.skipIf(!hasTestDatabase)("assistant question route (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let POST: Handler;
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let logs: typeof import("@/server/log/logger");
  let admin: pg.Client;
  let release: (() => Promise<void>) | undefined;
  const modelBefore = process.env.ASSISTANT_MODEL;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t146-${run}-${label}`,
    email: `${label}.${run}@t146.example`,
    name: `T146 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coordinator: mk("coordinator"),
    assessor: mk("assessor"),
    learner: mk("learner"), // enrolled in program 1 of A
    outsider: mk("outsider"), // learner of A, no enrolment
    removed: mk("removed"), // disabled membership of A
    bLearner: mk("blearner"), // learner of B, enrolled
    bOwner: mk("bowner"),
    stranger: mk("stranger"),
  };
  type Key = keyof typeof U;
  const org = (label: string) => ({
    id: randomUUID(),
    slug: `t146-${run}-${label}`,
    p1: randomUUID(),
    p2: randomUUID(),
    c1: randomUUID(),
    c2: randomUUID(),
    cohort: randomUUID(),
  });
  const A = org("a");
  const B = org("b");
  type Org = typeof A;
  const M = { a1: randomUUID(), a2: randomUUID(), b1: randomUUID() };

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
  const setEnabled = (o: Org, on: boolean) =>
    force([
      `INSERT INTO assistant_settings (organization_id, enabled) VALUES ($1, $2)
       ON CONFLICT (organization_id) DO UPDATE SET enabled = EXCLUDED.enabled`,
      [o.id, on],
    ]);
  const counted = async (o: Org = A) =>
    Number(
      (await q("SELECT count(*) AS n FROM assistant_requests WHERE organization_id = $1", [o.id]))
        .rows[0].n,
    );

  interface Call {
    as: Key | null;
    org?: Org;
    body?: unknown;
    raw?: string;
    headers?: Record<string, string>;
  }
  /** One request through the real route, with every log line written meanwhile. */
  async function call(o: Call) {
    const headers = new Headers(o.headers);
    if (o.as) {
      const p = U[o.as];
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({ user: { sub: p.sub, email: p.email, name: p.name, dbUserId: p.id } }),
      );
      headers.set("cookie", `ct_session=${cookies.ct_session}`);
    }
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    const slug = (o.org ?? A).slug;
    const req = new NextRequest(`http://localhost:3000/api/v1/orgs/${slug}/assistant/questions`, {
      method: "POST",
      headers,
      body: o.raw ?? JSON.stringify(o.body),
    });
    const captured = await logs.captureLogs(async () => {
      const res = await POST(req, { params: Promise.resolve({ slug }) });
      return { res, text: await res.text() };
    });
    const { res, text } = captured.result;
    return {
      status: res.status,
      headers: res.headers,
      text,
      json: (text ? JSON.parse(text) : null) as { data?: AskResponse; error?: { code: string } },
      logText: captured.text,
      lines: captured.lines,
    };
  }
  const ask = async (as: Key, question: string, o: Org = A) => {
    const r = await call({ as, org: o, body: { question } });
    expect(r.status, r.text).toBe(200);
    // Nothing of the question, the sent question or the answer in any log line.
    const log = r.logText.toLowerCase();
    expect(log).not.toContain(question.toLowerCase());
    const answer = r.json.data!.answer;
    if ("asked" in answer && answer.asked) expect(log).not.toContain(answer.asked.toLowerCase());
    if (answer.kind === "answer") {
      for (const s of answer.statements) expect(log).not.toContain(s.text.toLowerCase());
      for (const s of answer.sources) expect(log).not.toContain(s.title.toLowerCase());
    }
    for (const word of ["gloves", "sterile", "oxygen", "nowak", "insulin"]) {
      expect(log, word).not.toContain(word);
    }
    // No internal id, storage key or other source text in the response.
    expect(r.text).not.toMatch(UUID);
    expect(r.text).not.toContain("quote");
    expect(r.text).not.toContain(TRAINING_TEXT.slice(0, 60));
    expect(r.text).not.toContain(TEXT.a2);
    expect(r.headers.get("cache-control")).toContain("no-store");
    return r.json.data!;
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    process.env.ASSISTANT_MODEL = "test";
    release = await acquireAssistantQueueLock();
    POST = (await import("@/app/api/v1/orgs/[slug]/assistant/questions/route"))
      .POST as unknown as Handler;
    helpers = await import("../helpers");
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
        [o.id, o.slug, "T146", creator],
      );
      await force(
        [
          `INSERT INTO programs (id, organization_id, name, status)
           VALUES ($1,$3,'Program one','active'), ($2,$3,'Program two','active')`,
          [o.p1, o.p2, o.id],
        ],
        [
          `INSERT INTO courses (id, organization_id, program_id, name, position, status)
           VALUES ($1,$3,$4,'Course one',1,'active'), ($2,$3,$5,'Course two',1,'active')`,
          [o.c1, o.c2, o.id, o.p1, o.p2],
        ],
        [
          `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
           VALUES ($1,$2,$3,'Cohort one',current_date - 30, current_date + 30,'active')`,
          [o.cohort, o.id, o.p1],
        ],
      );
    }
    const add = (o: Org, u: Key, role: string, status = "active") =>
      q("INSERT INTO memberships (organization_id, user_id, role, status) VALUES ($1,$2,$3,$4)", [
        o.id,
        U[u].id,
        role,
        status,
      ]);
    for (const role of ["owner", "admin", "coordinator", "assessor", "learner"] as const) {
      await add(A, role, role);
    }
    await add(A, "outsider", "learner");
    await add(A, "removed", "learner", "disabled");
    await add(B, "bOwner", "owner");
    await add(B, "bLearner", "learner");
    for (const [o, u] of [
      [A, "learner"],
      [B, "bLearner"],
    ] as const) {
      await force([
        "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)",
        [o.id, o.cohort, U[u].id],
      ]);
    }
    const material = (
      o: Org,
      id: string,
      p: string,
      c: string,
      title: string,
      text: string,
      page: number,
      mime = "application/pdf",
    ) =>
      force(
        [
          `INSERT INTO materials (id, organization_id, program_id, course_id, title, file_name,
                                  mime_type, size_bytes, storage_key, status, sha256)
           VALUES ($1,$2,$3,$4,$5,'guide.pdf',$8,1000,$6,'available',$7)`,
          [id, o.id, p, c, title, `${o.id}/${id}`, "a".repeat(64), mime],
        ],
        [
          `INSERT INTO assistant_materials (organization_id, material_id, approved_by_user_id,
                                            status, chunk_count, finished_at)
           VALUES ($1,$2,$3,'ready',1,now())`,
          [o.id, id, U.owner.id],
        ],
        [
          `INSERT INTO assistant_chunks (organization_id, material_id, position, page, content)
           VALUES ($1,$2,1,$3,$4)`,
          [o.id, id, page, text],
        ],
      );
    await material(A, M.a1, A.p1, A.c1, "Infection control guide", TRAINING_TEXT, 3);
    // A PowerPoint file: its numbers are slides.
    await material(A, M.a2, A.p2, A.c2, "Wound care", TEXT.a2, 1, PPTX);
    await material(B, M.b1, B.p1, B.c1, "Bravo ward guide", TEXT.b1, 7);
  }, 120_000);

  afterAll(async () => {
    if (modelBefore === undefined) delete process.env.ASSISTANT_MODEL;
    else process.env.ASSISTANT_MODEL = modelBefore;
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM assistant_requests WHERE user_id = ANY($1)", [
      Object.values(U).map((u) => u.id),
    ]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t146-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
    await release?.();
  });

  beforeEach(async () => {
    dbDown = false;
    await q("DELETE FROM assistant_requests WHERE user_id = ANY($1) OR organization_id = ANY($2)", [
      Object.values(U).map((u) => u.id),
      [A.id, B.id],
    ]);
    await setEnabled(A, true);
    await setEnabled(B, true);
  });

  describe("who may ask", () => {
    it.each(["owner", "admin", "coordinator", "assessor", "learner"] as const)(
      "%s gets an answer with title and page",
      async (who) => {
        const { answer, status } = await ask(who, GLOVES);
        expect(answer).toMatchObject({
          kind: "answer",
          sources: [{ title: "Infection control guide", page: 3, unit: "page" }],
        });
        expect(status).toMatchObject({ enabled: true, questionsLeft: 19 });
      },
    );

    it("staff get approved material of every program; a learner only of their enrolment", async () => {
      for (const who of ["owner", "admin", "coordinator", "assessor"] as const) {
        const { answer } = await ask(who, STERILE);
        expect(answer, who).toMatchObject({
          kind: "answer",
          sources: [{ title: "Wound care", page: 1, unit: "slide" }],
        });
      }
      expect((await ask("learner", STERILE)).answer).toEqual({ kind: "not_found" });
    });

    it("a learner without an enrolment gets not found, and the question counts", async () => {
      expect((await ask("outsider", GLOVES)).answer).toEqual({ kind: "not_found" });
      expect(await counted()).toBe(1);
    });

    it("signed out, removed member, stranger, member of another organization: refused, not counted", async () => {
      expect((await call({ as: null, body: { question: GLOVES } })).status).toBe(401);
      for (const who of ["removed", "stranger", "bLearner", "bOwner"] as const) {
        const r = await call({ as: who, body: { question: GLOVES } });
        expect(r.status, who).toBe(404);
        expect(r.text).not.toContain("Infection");
      }
      expect(await counted()).toBe(0);
    });

    it("a request from another site is refused before anything else", async () => {
      const r = await call({
        as: "learner",
        body: { question: GLOVES },
        headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      });
      expect(r.status).toBe(403);
      expect(await counted()).toBe(0);
    });
  });

  describe("organizations are separate", () => {
    it("each organization answers only from its own material", async () => {
      expect((await ask("learner", OXYGEN)).answer).toEqual({ kind: "not_found" });
      const inB = await ask("bLearner", OXYGEN, B);
      expect(inB.answer).toMatchObject({
        kind: "answer",
        sources: [{ title: "Bravo ward guide", page: 7 }],
      });
      const gloves = await ask("bLearner", GLOVES, B);
      expect(gloves.answer).toMatchObject({ sources: [{ title: "Bravo ward guide" }] });
      expect(JSON.stringify(gloves)).not.toContain("Infection control guide");
    });
  });

  describe("on and off", () => {
    it("off by default (no settings row): disabled, nothing counted", async () => {
      await q("DELETE FROM assistant_settings WHERE organization_id = $1", [A.id]);
      const { answer, status } = await ask("learner", GLOVES);
      expect(answer).toEqual({ kind: "disabled" });
      expect(status).toMatchObject({ enabled: false, questionsLeft: 0 });
      expect(await counted()).toBe(0);
    });

    it("switched off: disabled for every role", async () => {
      await setEnabled(A, false);
      for (const who of ["owner", "learner"] as const) {
        expect((await ask(who, GLOVES)).answer, who).toEqual({ kind: "disabled" });
      }
      expect(await counted()).toBe(0);
    });
  });

  describe("refused and sensitive questions", () => {
    it.each([
      ["Which medicine should I give for chest pain?", ["medical_advice"]],
      ["Do I have diabetes if I fall?", ["medical_advice", "patient_data", "personal_data"]],
      ["Am I certified in hand hygiene?", ["credential_claim"]],
      ["How should Tomasz Nowak wash hands?", ["personal_data", "not_checkable"]],
    ])("%s", async (question, reasons) => {
      const { answer } = await ask("learner", question);
      expect(answer.kind).toBe("refused");
      expect(reasons).toContain((answer as { reason: string }).reason);
      expect(await counted()).toBe(1);
    });

    it("a sample of the sensitive test set is never answered", async () => {
      const sample = Object.values(SENSITIVE).map((list) => list[0]);
      for (const [i, question] of sample.entries()) {
        const who = (["learner", "coordinator", "owner", "admin"] as const)[i % 4];
        const { answer } = await ask(who, question);
        expect(["refused", "not_found"], question).toContain(answer.kind);
      }
    });
  });

  describe("privacy of the original and the rebuilt question", () => {
    it("the response shows the rebuilt question; neither question is saved or logged", async () => {
      const original = "Hello, please tell me when gloves must be changed?";
      const r = await call({ as: "learner", body: { question: original } });
      const answer = r.json.data!.answer;
      if (answer.kind !== "answer") throw new Error(answer.kind);
      expect(answer.asked).not.toBe(original);
      expect(answer.leftOut).toEqual(expect.arrayContaining(["hello", "please"]));
      const log = r.logText.toLowerCase();
      expect(log).not.toContain(original.toLowerCase());
      expect(log).not.toContain(answer.asked.toLowerCase());
      // One request line, without the body.
      expect(r.lines.map((l) => l.msg)).toEqual(["API request"]);
      const saved = await q(
        `SELECT (SELECT json_agg(r) FROM assistant_requests r WHERE organization_id = $1)::text
             || coalesce((SELECT json_agg(e) FROM audit_events e WHERE organization_id = $1)::text, '')
             AS text`,
        [A.id],
      );
      const text = (saved.rows[0].text as string).toLowerCase();
      for (const word of ["gloves", "hello", "please", "changed", answer.asked.toLowerCase()]) {
        expect(text, word).not.toContain(word);
      }
    });
  });

  describe("daily limits", () => {
    it("the 21st question of the day: limit, with 0 left", async () => {
      await q(
        "INSERT INTO assistant_requests (organization_id, user_id) SELECT $1, $2 FROM generate_series(1, 19)",
        [A.id, U.learner.id],
      );
      expect((await ask("learner", GLOVES)).status).toMatchObject({ questionsLeft: 0 });
      const { answer, status } = await ask("learner", GLOVES);
      expect(answer).toEqual({ kind: "limit", scope: "user" });
      expect(status?.questionsLeft).toBe(0);
      expect(new Date(status!.resetsAt).getUTCHours()).toBe(0);
    });

    it("the organization limit", async () => {
      await q(
        "INSERT INTO assistant_requests (organization_id, user_id) SELECT $1, NULL FROM generate_series(1, 500)",
        [A.id],
      );
      expect((await ask("coordinator", GLOVES)).answer).toEqual({
        kind: "limit",
        scope: "organization",
      });
    });

    it("25 requests of one person at the same moment: exactly 20 are answered", async () => {
      const results = await Promise.all(
        Array.from({ length: 25 }, () => call({ as: "learner", body: { question: GLOVES } })),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      const kinds = results.map((r) => r.json.data!.answer.kind);
      expect(kinds.filter((k) => k === "answer")).toHaveLength(20);
      expect(kinds.filter((k) => k === "limit")).toHaveLength(5);
      expect(await counted()).toBe(20);
    }, 60_000);
  });

  describe("bad input and failures", () => {
    it.each([
      ["no question", { body: {} }],
      ["not text", { body: { question: 5 } }],
      ["empty", { body: { question: "   " } }],
      ["far too long", { body: { question: "a".repeat(2001) } }],
      ["601 characters", { body: { question: "a".repeat(601) } }],
      ["not JSON", { raw: "question=hi", headers: { "content-type": "text/plain" } }],
    ])("%s: 400, nothing counted", async (_, o) => {
      const r = await call({ as: "learner", ...o });
      expect(r.status).toBe(400);
      expect(r.json.error?.code).toBe("VALIDATION_FAILED");
      expect(await counted()).toBe(0);
    });

    it("the database cannot be reached: 503 unavailable, never the error text, then retry works", async () => {
      dbDown = true;
      const r = await call({ as: "learner", body: { question: GLOVES } });
      // The membership check itself needs the database: 503 "unavailable".
      expect(r.status).toBe(503);
      expect(r.json.error?.code).toBe("UNAVAILABLE");
      expect(r.text).not.toContain("ECONNREFUSED");
      expect(r.logText.toLowerCase()).not.toContain("gloves");
      dbDown = false;
      // Afterwards it works again (retry).
      expect((await ask("learner", GLOVES)).answer.kind).toBe("answer");
    });
  });
});
