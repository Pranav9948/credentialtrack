import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answerQuestion, type QuestionStore } from "@/server/assistant/answer";
import type { AssistantModel } from "@/server/assistant/model";
import { captureLogs, logger } from "@/server/log/logger";
import { SENSITIVE, TRAINING_TEXT } from "../assistant/sensitive-questions";
import { APP_ROLE, INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireAssistantQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 14: the database of the AI assistant (drizzle/0059_assistant.sql) on real PostgreSQL.
 *
 * The file skips itself while the migration is not in the folder.
 * Each test runs in ONE transaction that is rolled back, where now() stands still. Only the tests
 * with simultaneous questions commit, in organizations of their own. All data is invented.
 */
const ready = hasTestDatabase && existsSync("drizzle/0059_assistant.sql");

const FOR_APP = [
  "app.assistant_approve_material(uuid,uuid,boolean)",
  "app.assistant_finish_question(uuid,uuid,text,text,integer,text,integer,integer)",
  "app.assistant_search(uuid,uuid,text)",
  "app.assistant_set_enabled(uuid,boolean)",
  "app.assistant_start_question(uuid)",
  "app.assistant_status(uuid)",
  "app.assistant_usage(uuid)",
  "app.assistant_withdraw_material(uuid,uuid)",
];
const FOR_WORKER = [
  "app.claim_assistant_material()",
  "app.complete_assistant_material(uuid,uuid,uuid,jsonb)",
  "app.fail_assistant_material(uuid,uuid,uuid,text)",
  "app.purge_assistant_requests(integer)",
];
const INTERNAL = [
  "app.assistant_audit(uuid,text,text,uuid,jsonb)",
  "app.assistant_is_on(uuid)",
  "app.assistant_limits()",
  "app.assistant_mark_failed(uuid,uuid,text)",
];
const TABLES = [
  "assistant_chunks",
  "assistant_materials",
  "assistant_requests",
  "assistant_settings",
];

async function connect() {
  const c = new pg.Client({ connectionString: TEST_DB.admin });
  await c.connect();
  return c;
}

/** Everything a test does, on the admin connection, as the person or worker it names. */
function fixture(client: pg.Client) {
  const s = new Session(client);
  const as = (userId: string, o: Org, sql: string, params: unknown[] = []) =>
    s.as(APP_ROLE, sql, params, { userId, orgId: o.id });
  const refused = (userId: string, o: Org, sql: string, params: unknown[] = []) =>
    s.refused(APP_ROLE, sql, params, { userId, orgId: o.id });
  /** The worker: the app role without a person. */
  const worker = (sql: string, params: unknown[] = []) => s.as(APP_ROLE, sql, params);

  /** A fixture change without the guard triggers. */
  async function force(sql: string, params: unknown[]) {
    await s.q("SET LOCAL session_replication_role = replica");
    await s.q(sql, params);
    await s.q("SET LOCAL session_replication_role = origin");
  }
  async function material(o: Org, program = o.program) {
    const m = { id: randomUUID(), course: randomUUID() };
    await force(
      `INSERT INTO courses (id, organization_id, program_id, name, position)
       VALUES ($1::uuid, $2, $3, 'Course ' || $1::text, (random() * 900)::int)`,
      [m.course, o.id, program],
    );
    await force(
      `INSERT INTO materials (id, organization_id, program_id, course_id, title, file_name,
                              mime_type, size_bytes, storage_key, status, sha256)
       VALUES ($1,$2,$3,$4,'Guide','guide.pdf','application/pdf',1000,$5,'available',$6)`,
      [m.id, o.id, program, m.course, `${o.id}/${m.id}`, "a".repeat(64)],
    );
    return m;
  }
  const approve = async (user: string, o: Org, id: string) =>
    (await as(user, o, "SELECT app.assistant_approve_material($1,$2,true) AS state", [o.id, id]))
      .rows[0].state as string | null;
  /** Reads every waiting material. */
  async function readAll(text: string) {
    for (;;) {
      const { rows } = await worker("SELECT * FROM app.claim_assistant_material()");
      if (rows.length === 0) return;
      await worker("SELECT app.complete_assistant_material($1,$2,$3,$4::jsonb)", [
        rows[0].organization_id,
        rows[0].material_id,
        rows[0].claim_token,
        JSON.stringify([{ page: 1, content: text }]),
      ]);
    }
  }
  const enable = (o: Org, on = true, user = o.owner) =>
    as(user, o, "SELECT app.assistant_set_enabled($1,$2)", [o.id, on]);
  const start = async (user: string, o: Org) =>
    (await as(user, o, "SELECT * FROM app.assistant_start_question($1)", [o.id])).rows[0] as {
      outcome: string;
      request_id: string | null;
    };
  const search = async (user: string, o: Org, request: string | null) =>
    (
      await as(user, o, "SELECT material_id FROM app.assistant_search($1,$2,'gloves')", [
        o.id,
        request,
      ])
    ).rows.map((r) => r.material_id as string);
  /** Which materials does this person get an answer from? */
  const found = async (user: string, o: Org) =>
    (await search(user, o, (await start(user, o)).request_id)).sort();
  /** Adds questions to the log, as if they had been asked. */
  const asked = (o: Org, user: string | null, n: number, at = "now()") =>
    s.q(
      `INSERT INTO assistant_requests (organization_id, user_id, asked_at)
       SELECT $1, $2, ${at} FROM generate_series(1, $3)`,
      [o.id, user, n],
    );
  const join = (o: Org, user: string, role: string) =>
    s.q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
      o.id,
      user,
      role,
    ]);
  return {
    ...{ s, as, refused, worker, force, material, approve, readAll },
    ...{ enable, start, search, found, asked, join },
  };
}
type Fixture = ReturnType<typeof fixture>;

describe.skipIf(!ready)("assistant (real PostgreSQL)", () => {
  let admin: pg.Client;
  let release: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    release = await acquireAssistantQueueLock();
    admin = await connect();
  }, 120_000);
  afterAll(async () => {
    await admin?.end();
    await release?.();
  });

  describe("roles and rights", () => {
    it("the two roles are safe", async () => {
      const { rows } = await admin.query(
        `SELECT rolname, rolcanlogin,
                rolsuper OR rolbypassrls OR rolreplication OR rolcreaterole OR rolcreatedb
                  OR rolinherit AS more
           FROM pg_roles WHERE rolname IN ('credentialtrack_app', 'credentialtrack_rls')
          ORDER BY rolname`,
      );
      expect(rows).toEqual([
        { rolname: "credentialtrack_app", rolcanlogin: true, more: false },
        { rolname: "credentialtrack_rls", rolcanlogin: false, more: false },
      ]);
      const memberOf = await admin.query(
        "SELECT 1 FROM pg_auth_members WHERE member IN ('credentialtrack_app'::regrole, 'credentialtrack_rls'::regrole)",
      );
      expect(memberOf.rowCount).toBe(0);
    });
    it("a real login of the app cannot become the helper role or the owner", async () => {
      const app = new pg.Client({ connectionString: TEST_DB.app });
      await app.connect();
      try {
        for (const role of ["credentialtrack_rls", "credentialtrack_owner"]) {
          await expect(app.query(`SET ROLE ${role}`)).rejects.toMatchObject({ code: "42501" });
        }
      } finally {
        await app.end();
      }
    });
    it("exactly the intended functions can be called, by the app role only", async () => {
      const { rows } = await admin.query(
        `SELECT p.oid::regprocedure::text AS sig, o.rolname AS owner,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app,
                has_function_privilege('public', p.oid, 'EXECUTE') AS everybody,
                (SELECT count(*)::int FROM unnest($1::text[]) r
                  WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS integrations,
                'search_path=pg_catalog, pg_temp' = ANY (p.proconfig) AS path
           FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
          WHERE p.pronamespace = 'app'::regnamespace AND p.proname LIKE '%assistant%'`,
        [Object.values(INTEGRATION_ROLES)],
      );
      expect(rows.map((r) => r.sig).sort()).toEqual(
        [...FOR_APP, ...FOR_WORKER, ...INTERNAL].sort(),
      );
      for (const r of rows) {
        expect(r, r.sig).toMatchObject({
          owner: "credentialtrack_rls",
          app: !INTERNAL.includes(r.sig),
          everybody: false,
          integrations: 0,
          path: true,
        });
      }
    });
    it("row security is forced, and the app role may only read approvals", async () => {
      for (const table of TABLES) {
        const { rows } = await admin.query(
          `SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
                  has_table_privilege('credentialtrack_app', c.oid,
                    'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS whole_table,
                  has_any_column_privilege('credentialtrack_app', c.oid, 'INSERT,UPDATE') AS writes,
                  has_any_column_privilege('credentialtrack_app', c.oid, 'SELECT') AS reads
             FROM pg_class c WHERE c.oid = $1::regclass`,
          [`public.${table}`],
        );
        expect(rows, table).toEqual([
          {
            forced: true,
            whole_table: false,
            writes: false,
            reads: table === "assistant_materials",
          },
        ]);
      }
    });
    it("the log has codes, numbers and ids only", async () => {
      const { rows } = await admin.query(
        `SELECT column_name || ' ' || data_type AS c FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'assistant_requests'`,
      );
      expect(rows.map((r) => r.c).sort()).toEqual([
        "asked_at timestamp with time zone",
        "duration_ms integer",
        "id uuid",
        "input_tokens integer",
        "model text",
        "organization_id uuid",
        "output_tokens integer",
        "reason text",
        "result text",
        "source_count smallint",
        "user_id uuid",
      ]);
    });
    it("PostgreSQL does not log statements or their parameters", async () => {
      const { rows } = await admin.query(
        `SELECT current_setting('log_statement') AS statement,
                current_setting('log_min_duration_statement') AS duration,
                current_setting('log_parameter_max_length_on_error') AS on_error`,
      );
      expect(rows).toEqual([{ statement: "none", duration: "-1", on_error: "0" }]);
    });
  });

  describe("in one transaction", () => {
    let f: Fixture;
    let a: Org;
    let b: Org;
    let inA: { id: string; course: string };
    let inB: { id: string; course: string };
    beforeEach(async () => {
      await admin.query("BEGIN");
      f = fixture(admin);
      a = await f.s.createOrg("aia");
      b = await f.s.createOrg("aib");
      inA = await f.material(a);
      inB = await f.material(b);
      await f.approve(a.coordinator, a, inA.id);
      await f.approve(b.coordinator, b, inB.id);
      await f.readAll("Change gloves between patients.");
      await f.enable(a);
      await f.enable(b);
    });
    afterEach(() => admin.query("ROLLBACK"));

    // ------------------------------------------------------------ organizations
    it("two organizations: each finds only its own approved material", async () => {
      for (const user of [a.owner, a.learner1]) expect(await f.found(user, a)).toEqual([inA.id]);
      for (const user of [b.owner, b.learner1]) expect(await f.found(user, b)).toEqual([inB.id]);
    });
    it("the ids of the other organization give nothing, whatever the session says", async () => {
      const theirs = await f.start(b.owner, b);
      for (const session of [a, b]) {
        const run = (sql: string, params: unknown[]) => f.as(a.owner, session, sql, params);
        const started = await run("SELECT * FROM app.assistant_start_question($1)", [b.id]);
        expect(started.rows[0].outcome).toBe("disabled");
        const pieces = await run("SELECT * FROM app.assistant_search($1,$2,'gloves')", [
          b.id,
          theirs.request_id,
        ]);
        expect(pieces.rows).toEqual([]);
        const finished = await run(
          "SELECT app.assistant_finish_question($1,$2,'not_found',NULL,0,NULL,NULL,NULL) AS ok",
          [b.id, theirs.request_id],
        );
        expect(finished.rows[0].ok).toBe(false);
        expect((await run("SELECT * FROM app.assistant_usage($1)", [b.id])).rows).toEqual([]);
        expect((await run("SELECT * FROM app.assistant_status($1)", [b.id])).rows).toEqual([]);
        for (const sql of [
          "SELECT app.assistant_set_enabled($1, false), $2::uuid",
          "SELECT app.assistant_approve_material($1, $2, true)",
          "SELECT app.assistant_withdraw_material($1, $2)",
        ]) {
          expect((await f.refused(a.owner, session, sql, [b.id, inB.id])).code, sql).toBe("42501");
        }
      }
      // A material of B, named together with the own organization.
      expect(await f.approve(a.owner, a, inB.id)).toBeNull();
      const seen = await f.as(a.owner, a, "SELECT material_id FROM assistant_materials");
      expect(seen.rows).toEqual([{ material_id: inA.id }]);
    });
    it("an owner of both organizations: the session of A gives nothing of B", async () => {
      // The role check alone would allow all of this, so only the session check can refuse it.
      await f.join(b, a.owner, "owner");
      const inSession = (o: Org, sql: string) =>
        f.as(a.owner, o, sql, sql.includes("$1") ? [b.id] : []);
      const approvals = async (o: Org) =>
        (await inSession(o, "SELECT material_id FROM assistant_materials")).rows;
      const start = async (o: Org) =>
        (await inSession(o, "SELECT * FROM app.assistant_start_question($1)")).rows[0].outcome;
      const switchOfB = async () =>
        (
          await admin.query("SELECT enabled FROM assistant_settings WHERE organization_id = $1", [
            b.id,
          ])
        ).rows;

      expect(await approvals(a)).toEqual([{ material_id: inA.id }]);
      expect(await start(a)).toBe("disabled");
      const counted = await admin.query(
        "SELECT 1 FROM assistant_requests WHERE organization_id = $1",
        [b.id],
      );
      expect(counted.rowCount).toBe(0);
      for (const before of [true, false]) {
        await f.enable(b, before);
        for (const on of [true, false]) {
          const sql = "SELECT app.assistant_set_enabled($1,$2)";
          expect((await f.refused(a.owner, a, sql, [b.id, on])).code).toBe("42501");
          expect(await switchOfB()).toEqual([{ enabled: before }]);
        }
      }

      // The same person in the session of B may do all of it.
      await f.enable(b, true, a.owner);
      expect(await approvals(b)).toEqual([{ material_id: inB.id }]);
      expect(await start(b)).toBe("ok");
    });
    it("the app role cannot reach the tables directly", async () => {
      for (const sql of [
        "SELECT * FROM assistant_chunks",
        "SELECT * FROM assistant_requests",
        "SELECT * FROM assistant_settings",
        "SELECT claim_token FROM assistant_materials",
        "DELETE FROM assistant_materials",
        "UPDATE assistant_settings SET enabled = true",
        "UPDATE assistant_materials SET status = 'ready'",
        "INSERT INTO assistant_settings (organization_id) VALUES (gen_random_uuid())",
      ]) {
        expect((await f.refused(a.owner, a, sql)).code, sql).toBe("42501");
      }
      // A learner may read the table, but row security shows nothing.
      const { rows } = await f.as(a.learner1, a, "SELECT material_id FROM assistant_materials");
      expect(rows).toEqual([]);
    });

    // ------------------------------------------------------------ which material
    it("not approved or not confirmed: not found", async () => {
      const other = await f.material(a);
      expect(await f.found(a.owner, a)).toEqual([inA.id]);
      const e = await f.refused(a.owner, a, "SELECT app.assistant_approve_material($1,$2,false)", [
        a.id,
        other.id,
      ]);
      expect(e.code).toBe("23514");
    });
    it("archived material, course or program: not found, at once", async () => {
      for (const [sql, id] of [
        ["UPDATE materials SET status = 'archived' WHERE id = $1", inA.id],
        ["UPDATE courses SET status = 'archived' WHERE id = $1", inA.course],
        ["UPDATE programs SET status = 'archived' WHERE id = $1", a.program],
      ]) {
        await admin.query("SAVEPOINT state");
        await f.force(sql, [id]);
        for (const user of [a.owner, a.learner1]) {
          expect(await f.found(user, a), sql).toEqual([]);
        }
        await admin.query("ROLLBACK TO state");
      }
      expect(await f.found(a.learner1, a)).toEqual([inA.id]);
    });
    it("approval taken back: the text is deleted, not only hidden", async () => {
      await f.as(a.coordinator, a, "SELECT app.assistant_withdraw_material($1,$2)", [a.id, inA.id]);
      expect(await f.found(a.owner, a)).toEqual([]);
      const left = await admin.query("SELECT 1 FROM assistant_chunks WHERE organization_id = $1", [
        a.id,
      ]);
      expect(left.rowCount).toBe(0);
    });
    it("a learner finds only material of the own program", async () => {
      const program = randomUUID(); // nobody is enrolled in it
      await f.force("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'Other')", [
        program,
        a.id,
      ]);
      await f.force("UPDATE programs SET status = 'active' WHERE id = $1", [program]);
      const other = await f.material(a, program);
      await f.approve(a.admin, a, other.id);
      await f.readAll("Change gloves often.");
      expect(await f.found(a.learner1, a)).toEqual([inA.id]);
      expect(await f.found(a.learner2, a)).toEqual([]); // a member, but in no cohort
      expect(await f.found(a.coordinator, a)).toEqual([inA.id, other.id].sort());
      await f.force(
        `UPDATE enrollments SET status = 'withdrawn', withdrawn_at = now(), withdrawal_reason = 'staff',
 withdrawal_note = 'Test' WHERE id = $1`,
        [a.enrollment],
      );
      expect(await f.found(a.learner1, a)).toEqual([]);
    });

    // ------------------------------------------------------------ who may do what
    it("a coordinator approves, but cannot switch; owner and admin can", async () => {
      const another = await f.material(a);
      expect(await f.approve(a.coordinator, a, another.id)).toBe("queued");
      for (const on of [true, false]) {
        for (const user of [a.coordinator, a.learner1, b.owner]) {
          const e = await f.refused(user, a, "SELECT app.assistant_set_enabled($1,$2)", [a.id, on]);
          expect(e.code).toBe("42501");
        }
      }
      const e = await f.refused(
        a.learner1,
        a,
        "SELECT app.assistant_approve_material($1,$2,true)",
        [a.id, another.id],
      );
      expect(e.code).toBe("42501");

      await f.enable(a, false, a.admin);
      expect((await f.start(a.owner, a)).outcome).toBe("disabled");
      await f.enable(a, true, a.owner);
      expect((await f.start(a.learner1, a)).outcome).toBe("ok");
      const { rows } = await admin.query(
        `SELECT action, actor_user_id AS who FROM audit_events
          WHERE organization_id = $1 AND action LIKE 'assistant.%abled' ORDER BY action`,
        [a.id],
      );
      expect(rows).toEqual([
        { action: "assistant.disabled", who: a.admin },
        { action: "assistant.enabled", who: a.owner },
        { action: "assistant.enabled", who: a.owner },
      ]);
    });
    it("is off without a setting", async () => {
      const c = await f.s.createOrg("aic");
      expect((await f.start(c.owner, c)).outcome).toBe("disabled");
    });
    it("a search needs the own, open question of the last 5 minutes", async () => {
      const { request_id } = await f.start(a.learner1, a);
      expect(await f.search(a.owner, a, request_id)).toEqual([]); // somebody else's question
      expect(await f.search(a.learner1, a, null)).toEqual([]);
      expect(await f.search(a.learner1, a, request_id)).toEqual([inA.id]);
      await admin.query("SAVEPOINT old");
      await admin.query(
        "UPDATE assistant_requests SET asked_at = now() - interval '5 minutes' WHERE id = $1",
        [request_id],
      );
      expect(await f.search(a.learner1, a, request_id)).toEqual([]);
      await admin.query("ROLLBACK TO old");
      const finish = async () =>
        (
          await f.as(
            a.learner1,
            a,
            "SELECT app.assistant_finish_question($1,$2,'not_found',NULL,0,NULL,NULL,NULL) AS ok",
            [a.id, request_id],
          )
        ).rows[0].ok;
      expect([await finish(), await finish()]).toEqual([true, false]); // once
      expect(await f.search(a.learner1, a, request_id)).toEqual([]);
    });
    it("worker functions refuse the session of every person; internal ones everybody", async () => {
      const id = "gen_random_uuid()";
      for (const user of [a.owner, a.admin, a.coordinator, a.learner1]) {
        for (const call of [
          "claim_assistant_material()",
          `complete_assistant_material(${id},${id},${id},'[]')`,
          `fail_assistant_material(${id},${id},${id},'internal')`,
          "purge_assistant_requests(1)",
        ]) {
          const e = await f.refused(user, a, `SELECT app.${call}`);
          expect(e, call).toEqual({ code: "42501", message: "For the worker only" });
        }
      }
      for (const call of [
        "assistant_limits()",
        `assistant_is_on(${id})`,
        `assistant_audit(${id},'x','x',${id},'{}')`,
        `assistant_mark_failed(${id},${id},'stale')`,
      ]) {
        expect((await f.refused(a.owner, a, `SELECT app.${call}`)).code, call).toBe("42501");
        expect((await f.s.refused(APP_ROLE, `SELECT app.${call}`)).code, call).toBe("42501");
      }
    });

    // ------------------------------------------------------------ limits and log
    it("20 questions per person, counted over all organizations", async () => {
      await f.join(b, a.learner1, "learner");
      await f.asked(a, a.learner1, 12);
      await f.asked(b, a.learner1, 7);
      expect((await f.start(a.learner1, b)).outcome).toBe("ok"); // number 20
      for (const o of [a, b]) {
        expect((await f.start(a.learner1, o)).outcome).toBe("user_limit");
        const { rows } = await f.as(a.learner1, o, "SELECT * FROM app.assistant_status($1)", [
          o.id,
        ]);
        expect(rows).toEqual([{ enabled: true, questions_left: 0 }]);
      }
      expect((await f.start(a.learner2, a)).outcome).toBe("ok"); // nobody else is affected
    });
    it("500 questions per organization", async () => {
      await f.asked(a, null, 499); // questions of deleted persons still count
      expect((await f.start(a.owner, a)).outcome).toBe("ok");
      expect((await f.start(a.admin, a)).outcome).toBe("organization_limit");
      expect((await f.start(b.owner, b)).outcome).toBe("ok");
    });
    it("the day starts at midnight UTC", async () => {
      const midnight = "(date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";
      await f.asked(a, a.owner, 20, `${midnight} - interval '1 microsecond'`);
      expect((await f.start(a.owner, a)).outcome).toBe("ok");
      await f.asked(a, a.owner, 19, midnight);
      expect((await f.start(a.owner, a)).outcome).toBe("user_limit");
    });
    it("the log refuses free text", async () => {
      const { request_id } = await f.start(a.owner, a);
      for (const values of [
        ["refused", "why do gloves break", null],
        ["refused", "gloves", null],
        ["refused", null, null],
        ["failed", "personal_data", null],
        ["not_found", "gloves", null],
        ["not_found", null, "why do gloves break"],
        ["Change gloves.", null, null],
      ]) {
        const e = await f.refused(
          a.owner,
          a,
          "SELECT app.assistant_finish_question($1,$2,$3,$4,0,$5,NULL,NULL)",
          [a.id, request_id, ...values],
        );
        expect(e.code, values.join()).toBe("23514");
      }
    });
    it("deletes after 90 days, in batches", async () => {
      await f.asked(a, null, 3, "now() - interval '91 days'");
      await f.asked(a, null, 1, "now() - interval '90 days'"); // exactly 90 days: stays
      await f.asked(a, null, 1);
      const purge = async () =>
        (await f.worker("SELECT app.purge_assistant_requests(2) AS n")).rows[0].n;
      expect([await purge(), await purge(), await purge()]).toEqual([2, 1, 0]);
      const left = await admin.query(
        "SELECT 1 FROM assistant_requests WHERE organization_id = $1",
        [a.id],
      );
      expect(left.rowCount).toBe(2);
      for (const n of [0, 10_001, null]) {
        const e = await f.s.refused(APP_ROLE, "SELECT app.purge_assistant_requests($1)", [n]);
        expect(e.code).toBe("22023");
      }
    });

    it("sensitive questions: refused, never sent, and no text in database or log", async () => {
      await f.force("UPDATE assistant_chunks SET content = $2 WHERE organization_id = $1", [
        a.id,
        TRAINING_TEXT,
      ]);
      const quote = "Change gloves between patients.";
      const ask = vi.fn<AssistantModel["ask"]>(async () => ({
        kind: "answer",
        statements: [{ text: quote, source: "S1", quote }],
      }));
      const store: QuestionStore = {
        async start() {
          // The limits have their own tests. Here every question is the first one of its day.
          await admin.query(
            "UPDATE assistant_requests SET asked_at = now() - interval '2 days' WHERE organization_id = $1",
            [a.id],
          );
          const { request_id } = await f.start(a.learner1, a);
          if (!request_id) throw new Error("not started");
          return { outcome: "ok", requestId: request_id };
        },
        async search(id, words) {
          const { rows } = await f.as(
            a.learner1,
            a,
            `SELECT material_id AS "materialId", material_title AS title, page, content
               FROM app.assistant_search($1,$2,$3)`,
            [a.id, id, words],
          );
          return rows;
        },
        async finish(id, r) {
          await f.as(
            a.learner1,
            a,
            "SELECT app.assistant_finish_question($1,$2,$3,$4,$5,$6,NULL,NULL)",
            [a.id, id, r.result, r.reason ?? null, r.sourceCount, r.model ?? null],
          );
        },
      };
      const run = (question: string) =>
        captureLogs(() =>
          answerQuestion({ store, model: { name: "test-model", ask }, log: logger }, question),
        );
      const questions = Object.values(SENSITIVE).flat();
      for (const question of questions) {
        const { result, lines } = await run(question);
        expect(["refused", "not_found"], question).toContain(result.kind);
        expect(lines, question).toEqual([]);
      }
      expect(ask).not.toHaveBeenCalled();
      // A good question still gets its answer.
      expect((await run("When must gloves be changed?")).result.kind).toBe("answer");

      const saved = await admin.query(
        `SELECT (SELECT json_agg(r) FROM assistant_requests r WHERE organization_id = $1)::text
             || (SELECT json_agg(e) FROM audit_events e WHERE organization_id = $1)::text AS text`,
        [a.id],
      );
      const text = (saved.rows[0].text as string).toLowerCase();
      for (const word of ["gloves", "change", "kowalski", "insulin", "parkinson", "panadol"]) {
        expect(text).not.toContain(word);
      }
      const finished = await admin.query(
        "SELECT 1 FROM assistant_requests WHERE organization_id = $1 AND result IS NOT NULL",
        [a.id],
      );
      expect(finished.rowCount).toBe(questions.length + 1);
    }, 30_000);
  });

  describe("at the same moment (these commit)", () => {
    const committed: Org[] = [];
    let pool: pg.Pool;
    beforeAll(() => {
      pool = new pg.Pool({ connectionString: TEST_DB.app, max: 10 });
    });
    afterAll(async () => {
      await pool?.end();
      for (const o of committed) {
        await admin.query("DELETE FROM organizations WHERE id = $1", [o.id]);
      }
      for (const o of committed) {
        await admin.query("DELETE FROM users WHERE id = ANY($1)", [
          [o.owner, o.admin, o.coordinator, o.learner1, o.learner2],
        ]);
      }
    });
    async function prepare(label: string, more?: (f: Fixture, o: Org) => Promise<unknown>) {
      await admin.query("BEGIN");
      try {
        const f = fixture(admin);
        const o = await f.s.createOrg(label);
        // Committed events would be claimed by the event processor tests (as in reminders.test.ts).
        await admin.query("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
        await f.enable(o);
        await more?.(f, o);
        await admin.query("COMMIT");
        committed.push(o);
        return o;
      } catch (error) {
        await admin.query("ROLLBACK");
        throw error;
      }
    }
    /** Like the app: an own connection and an own short transaction. */
    async function ask(user: string, o: Org, isolation = "READ COMMITTED") {
      const db = await pool.connect();
      try {
        await db.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [user, o.id],
        );
        const { rows } = await db.query("SELECT outcome FROM app.assistant_start_question($1)", [
          o.id,
        ]);
        await db.query("COMMIT");
        return rows[0].outcome as string;
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    }
    const tally = (outcomes: string[]) => {
      const n: Record<string, number> = {};
      for (const o of outcomes) n[o] = (n[o] ?? 0) + 1;
      return n;
    };

    it("one person, 60 questions at once in two organizations: exactly 20", async () => {
      const a = await prepare("aix");
      const b = await prepare("aiy", (f, o) => f.join(o, a.learner1, "learner"));
      const outcomes = await Promise.all(
        Array.from({ length: 60 }, (_, i) => ask(a.learner1, i % 2 ? a : b)),
      );
      expect(tally(outcomes)).toEqual({ ok: 20, user_limit: 40 });
    }, 60_000);
    it("five persons, 50 questions at once, 3 left for the organization: exactly 3", async () => {
      const o = await prepare("aiz", (f, org) => f.asked(org, null, 497));
      const people = [o.owner, o.admin, o.coordinator, o.learner1, o.learner2];
      const outcomes = await Promise.all(
        Array.from({ length: 50 }, (_, i) => ask(people[i % 5], o)),
      );
      expect(tally(outcomes)).toEqual({ ok: 3, organization_limit: 47 });
    }, 60_000);
    it("refuses a transaction that could count old data, and never waits for ever", async () => {
      const o = await prepare("aiw");
      await expect(ask(o.owner, o, "REPEATABLE READ")).rejects.toMatchObject({ code: "0A000" });
      const blocker = await connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('credentialtrack.assistant.organization:' || $1::text, 0))",
          [o.id],
        );
        await expect(ask(o.owner, o)).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await blocker.end();
      }
      expect(await ask(o.owner, o)).toBe("ok");
    }, 60_000);
  });
});
