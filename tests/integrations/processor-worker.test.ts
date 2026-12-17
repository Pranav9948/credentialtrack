import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  PROCESSOR_USAGE,
  localProcessorDatabaseUrl,
  parseProcessorArgs,
  runRetentionCleanup,
} from "@/server/integrations/processor/local";
import {
  CLEANUP_BATCH_LIMIT,
  ProcessorRoleError,
  createPgProcessorStore,
  type ClaimedEvent,
  type CleanupCounts,
  type FailResult,
  type ProcessorStore,
} from "@/server/integrations/processor/store";
import { runEventProcessor, type ProcessorLogger } from "@/server/integrations/processor/worker";

/** Stage 13.5: the worker loop with a fake store (no database). */
const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });

function capture() {
  const lines: { level: string; message: string; fields: Record<string, unknown> }[] = [];
  const log: ProcessorLogger = {
    info: (fields, message) => lines.push({ level: "info", message, fields }),
    warn: (fields, message) => lines.push({ level: "warn", message, fields }),
    error: (fields, message) => lines.push({ level: "error", message, fields }),
  };
  return { lines, log };
}

interface Script {
  events: ClaimedEvent[];
  process?: (e: ClaimedEvent) => Promise<{ outcome: string }>;
  fail?: (e: ClaimedEvent, code: string, permanent: boolean) => Promise<FailResult>;
}

function fakeStore(script: Script) {
  const calls: string[] = [];
  const store: ProcessorStore = {
    async claimOne() {
      const e = script.events.shift() ?? null;
      calls.push(e ? `claim:${e.eventId}` : "claim:none");
      return e;
    },
    async process(e) {
      calls.push(`process:${e.eventId}`);
      return script.process ? script.process(e) : { outcome: "pong" };
    },
    async fail(e, code, permanent) {
      calls.push(`fail:${e.eventId}:${code}:${permanent}`);
      return script.fail
        ? script.fail(e, code, permanent)
        : { status: "retrying", nextAttemptAt: null };
    },
  };
  return { store, calls };
}

const ev = (id: string, type = "ping"): ClaimedEvent => ({
  eventId: id,
  claimToken: `token-${id}-SECRET`,
  eventType: type,
});

describe("runEventProcessor", () => {
  it("claims one event at a time until nothing is due", async () => {
    const { store, calls } = fakeStore({ events: [ev("e1"), ev("e2", "enrollment.requested")] });
    const { log } = capture();
    const s = await runEventProcessor({ store, log });
    expect(calls).toEqual(["claim:e1", "process:e1", "claim:e2", "process:e2", "claim:none"]);
    expect(s).toMatchObject({ claimed: 2, succeeded: 2, stopped: "idle" });
  });

  it("an unknown event type fails permanently without calling the handler", async () => {
    const { store, calls } = fakeStore({
      events: [ev("e1", "learner.deleted")],
      fail: async () => ({ status: "failed", nextAttemptAt: null }),
    });
    const s = await runEventProcessor({ store, log: capture().log });
    expect(calls).toEqual(["claim:e1", "fail:e1:unknown_event_type:true", "claim:none"]);
    expect(s.failed).toBe(1);
  });

  it("retryable and permanent errors are recorded with the right flag", async () => {
    const errors: Record<string, Error> = {
      e1: pgError("40001", "could not serialize access"),
      e2: pgError("42501", "acting_member_invalid"),
      e3: pgError("22023", "invalid_payload"),
      e4: pgError("23514", "This cohort is not open for new enrollments"),
    };
    const { store, calls } = fakeStore({
      events: ["e1", "e2", "e3", "e4"].map((id) => ev(id, "enrollment.requested")),
      process: async (e) => {
        throw errors[e.eventId];
      },
      fail: async (_e, _code, permanent) => ({
        status: permanent ? "failed" : "retrying",
        nextAttemptAt: null,
      }),
    });
    const s = await runEventProcessor({ store, log: capture().log });
    expect(calls.filter((c) => c.startsWith("fail"))).toEqual([
      "fail:e1:db_serialization:false",
      "fail:e2:acting_member_invalid:false",
      "fail:e3:invalid_payload:true",
      "fail:e4:business_rule:true",
    ]);
    expect(s).toMatchObject({ retrying: 2, failed: 2 });
  });

  it("a lost claim writes nothing (no fail call)", async () => {
    const { store, calls } = fakeStore({
      events: [ev("e1")],
      process: async () => {
        throw pgError("42501", "claim_invalid");
      },
    });
    const s = await runEventProcessor({ store, log: capture().log });
    expect(calls).toEqual(["claim:e1", "process:e1", "claim:none"]);
    expect(s.claimLost).toBe(1);
  });

  it("a fail call refused with claim_invalid counts as a lost claim", async () => {
    const { store } = fakeStore({
      events: [ev("e1")],
      process: async () => {
        throw pgError("57014", "canceling statement due to statement timeout");
      },
      fail: async () => {
        throw pgError("42501", "claim_invalid");
      },
    });
    const s = await runEventProcessor({ store, log: capture().log });
    expect(s).toMatchObject({ claimLost: 1, retrying: 0, unrecorded: 0 });
  });

  it("a failure that cannot be recorded is left to the lease and the run continues", async () => {
    const { store, calls } = fakeStore({
      events: [ev("e1"), ev("e2")],
      process: async (e) => {
        if (e.eventId === "e1") throw new Error("Connection terminated unexpectedly");
        return { outcome: "pong" };
      },
      fail: async () => {
        throw new Error("Connection terminated unexpectedly");
      },
    });
    const s = await runEventProcessor({ store, log: capture().log });
    expect(s).toMatchObject({ unrecorded: 1, succeeded: 1 });
    expect(calls).toContain("process:e2");
  });

  it("dead letters are counted", async () => {
    const { store } = fakeStore({
      events: [ev("e1")],
      process: async () => {
        throw pgError("40P01", "deadlock detected");
      },
      fail: async () => ({ status: "dead_lettered", nextAttemptAt: null }),
    });
    expect((await runEventProcessor({ store, log: capture().log })).deadLettered).toBe(1);
  });

  it("stops claiming when the time budget minus the reserve is used up", async () => {
    let t = 0;
    const { store, calls } = fakeStore({
      events: [ev("e1"), ev("e2"), ev("e3")],
      process: async () => {
        t += 30_000;
        return { outcome: "pong" };
      },
    });
    const s = await runEventProcessor(
      { store, log: capture().log, now: () => t },
      { budgetMs: 90_000, reserveMs: 35_000 },
    );
    // 0 s: claim e1 (-> 30 s); 30 s: claim e2 (-> 60 s); 60 s > 55 s: stop.
    expect(s).toMatchObject({ claimed: 2, stopped: "budget" });
    expect(calls).not.toContain("claim:e3");
  });

  it("stops at maxEvents and when aborted", async () => {
    const a = fakeStore({ events: [ev("e1"), ev("e2")] });
    expect(
      await runEventProcessor({ store: a.store, log: capture().log }, { maxEvents: 1 }),
    ).toMatchObject({ claimed: 1, stopped: "max_events" });
    const controller = new AbortController();
    controller.abort();
    const b = fakeStore({ events: [ev("e1")] });
    expect(
      await runEventProcessor(
        { store: b.store, log: capture().log },
        { signal: controller.signal },
      ),
    ).toMatchObject({ claimed: 0, stopped: "aborted" });
  });

  it("a claim error ends the run; a wrong database role is thrown", async () => {
    const broken: ProcessorStore = {
      claimOne: async () => {
        throw pgError("08006", "connection failure");
      },
      process: async () => ({ outcome: "pong" }),
      fail: async () => ({ status: "retrying", nextAttemptAt: null }),
    };
    expect(await runEventProcessor({ store: broken, log: capture().log })).toMatchObject({
      stopped: "claim_error",
    });
    const wrongRole: ProcessorStore = {
      ...broken,
      claimOne: async () => {
        throw new ProcessorRoleError();
      },
    };
    await expect(runEventProcessor({ store: wrongRole, log: capture().log })).rejects.toThrow(
      ProcessorRoleError,
    );
  });

  it("logs codes and ids only: never tokens, error messages or odd event types", async () => {
    const { store } = fakeStore({
      events: [ev("e1"), ev("e2", 'evil"type with spaces')],
      process: async () => {
        throw pgError("23514", "Key (user_id)=(learner-SECRET) violates something");
      },
      fail: async () => ({ status: "failed", nextAttemptAt: null }),
    });
    const { lines, log } = capture();
    await runEventProcessor({ store, log });
    const text = JSON.stringify(lines);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("token-");
    expect(text).not.toContain("violates");
    expect(text).not.toContain("evil");
    expect(text).toContain('"code":"business_rule"');
    expect(text).toContain('"eventType":"invalid"');
  });
});

type Store = ReturnType<typeof createPgProcessorStore>;

describe("createPgProcessorStore", () => {
  function fakePool(role: string, answers: Record<string, unknown[] | (() => unknown[])> = {}) {
    const queries: string[] = [];
    const released: unknown[] = [];
    // A real EventEmitter: like a pg client, it THROWS on an "error" event without a listener.
    const client = Object.assign(new EventEmitter(), {
      async query<R extends Record<string, unknown>>(text: string) {
        queries.push(text);
        if (text.startsWith("SELECT current_user")) return { rows: [{ role }] as unknown as R[] };
        const key = Object.keys(answers).find((k) => text.includes(k));
        const found = key ? answers[key] : [];
        const answer = typeof found === "function" ? found() : found;
        if (answer instanceof Error) throw answer;
        return { rows: answer as R[] };
      },
      release: (destroy?: boolean | Error) => void released.push(destroy),
    });
    return { pool: { connect: async () => client }, queries, released, client };
  }

  it("T2 runs in one transaction with the timeouts, then commits", async () => {
    const { pool, queries } = fakePool("credentialtrack_integration_processor", {
      processor_process_event: [{ r: { outcome: "created", enrollmentId: "x" } }],
    });
    const store = createPgProcessorStore(pool);
    expect(await store.process(ev("e1"))).toEqual({ outcome: "created" });
    expect(queries).toEqual([
      "SELECT current_user AS role",
      "BEGIN",
      "SET LOCAL statement_timeout = '30s'",
      "SET LOCAL lock_timeout = '5s'",
      "SELECT app.processor_process_event($1, $2) AS r",
      "COMMIT",
    ]);
  });

  it("destroys a connection after a socket error, keeps it after a PostgreSQL error", async () => {
    const socket = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const a = fakePool("credentialtrack_integration_processor", {
      processor_process_event: socket as unknown as unknown[],
    });
    await expect(createPgProcessorStore(a.pool).process(ev("e1"))).rejects.toBe(socket);
    expect(a.released).toEqual([socket]);
    expect(a.queries).not.toContain("ROLLBACK"); // the connection is closed instead

    const database = Object.assign(new Error("invalid_payload"), {
      code: "22023",
      severity: "ERROR",
    });
    const b = fakePool("credentialtrack_integration_processor", {
      processor_process_event: database as unknown as unknown[],
    });
    await expect(createPgProcessorStore(b.pool).process(ev("e1"))).rejects.toBe(database);
    expect(b.queries.at(-1)).toBe("ROLLBACK");
    expect(b.released).toEqual([undefined]);
  });

  const LOST = () => new Error("Connection terminated unexpectedly");
  const P = "credentialtrack_integration_processor";

  it("a connection that breaks during an event is recorded as a failure, not an uncaught error", async () => {
    const pools = [
      fakePool(P, {
        processor_claim_events: [{ event_id: "e1", claim_token: "t", event_type: "ping" }],
      }),
      fakePool(P, {
        // What pg does: the event comes first, then the running query is rejected.
        processor_process_event: () => {
          pools[1].client.emit("error", LOST());
          throw LOST();
        },
      }),
      fakePool(P, { processor_fail_event: [{ event_status: "retrying", next_attempt_at: null }] }),
    ];
    let used = 0;
    const store = createPgProcessorStore({ connect: () => pools[used++].pool.connect() });
    const { lines, log } = capture();
    const s = await runEventProcessor({ store, log }, { maxEvents: 1 });
    expect(s).toMatchObject({ claimed: 1, succeeded: 0, retrying: 1, unrecorded: 0 });
    expect(lines[0].fields).toMatchObject({ code: "db_unavailable", status: "retrying" });
    // Nothing more is sent on the dead connection, and it is not reused.
    expect(pools[1].queries.at(-1)).toContain("processor_process_event");
    expect(pools.map((p) => p.released)).toEqual([[undefined], [expect.any(Error)], [undefined]]);
    expect(pools.map((p) => p.client.listenerCount("error"))).toEqual([0, 0, 0]);
  });

  it.each([
    ["claim", "processor_claim_events", (s: Store) => s.claimOne()],
    ["fail", "processor_fail_event", (s: Store) => s.fail(ev("e1"), "internal", false)],
    ["clean-up", "processor_retention_cleanup", (s: Store) => s.cleanup()],
  ])("a connection that breaks during the %s call is not reused", async (_name, sql, run) => {
    const p = fakePool(P, {
      [sql]: () => {
        p.client.emit("error", LOST());
        throw LOST();
      },
    });
    await expect(run(createPgProcessorStore(p.pool))).rejects.toThrow("terminated");
    expect(p.released).toEqual([expect.any(Error)]);
    expect(p.client.listenerCount("error")).toBe(0);
  });

  it("an answer that arrived before the connection broke counts, but the connection is closed", async () => {
    const p = fakePool(P, {
      COMMIT: () => {
        p.client.emit("error", LOST());
        return [];
      },
    });
    expect(await createPgProcessorStore(p.pool).process(ev("e1"))).toEqual({ outcome: "done" });
    expect(p.released).toEqual([expect.any(Error)]);
  });

  it("a FATAL error from PostgreSQL ends the connection: no ROLLBACK, not reused", async () => {
    const fatal = Object.assign(pgError("57P01", "terminating connection"), { severity: "FATAL" });
    const p = fakePool(P, {
      processor_process_event: () => {
        throw fatal;
      },
    });
    await expect(createPgProcessorStore(p.pool).process(ev("e1"))).rejects.toBe(fatal);
    expect(p.queries).not.toContain("ROLLBACK");
    expect(p.released).toEqual([fatal]);
  });

  it("refuses any other database role before running anything", async () => {
    const { pool, queries } = fakePool("credentialtrack_app");
    const store = createPgProcessorStore(pool);
    await expect(store.claimOne()).rejects.toBeInstanceOf(ProcessorRoleError);
    await expect(store.process(ev("e1"))).rejects.toBeInstanceOf(ProcessorRoleError);
    expect(queries.some((q) => q.includes("app.processor_"))).toBe(false);
    expect(queries).not.toContain("BEGIN");
    await expect(store.cleanup()).rejects.toBeInstanceOf(ProcessorRoleError);
    expect(queries.some((q) => q.includes("app.processor_"))).toBe(false);
  });

  const COUNTS = {
    payloadsPurged: 4,
    eventsDeleted: 3,
    idempotencyKeysDeleted: 2,
    secretsRetired: 1,
  };

  it("clean-up: checks the role, calls the function exactly once, returns only the four counts", async () => {
    const { pool, queries, released } = fakePool("credentialtrack_integration_processor", {
      processor_retention_cleanup: [{ r: { ...COUNTS, unexpected: "SECRET" } }],
    });
    expect(await createPgProcessorStore(pool).cleanup()).toEqual(COUNTS);
    expect(queries).toEqual([
      "SELECT current_user AS role",
      "SELECT app.processor_retention_cleanup() AS r",
    ]);
    expect(released).toEqual([undefined]);
  });

  it.each([
    ["no row", []],
    ["null", [{ r: null }]],
    ["a missing category", [{ r: { ...COUNTS, secretsRetired: undefined } }]],
    ["text", [{ r: { ...COUNTS, eventsDeleted: "3" } }]],
    ["a negative number", [{ r: { ...COUNTS, payloadsPurged: -1 } }]],
  ])("clean-up: %s is an error, never reported as zero", async (_name, rows) => {
    const { pool } = fakePool("credentialtrack_integration_processor", {
      processor_retention_cleanup: rows,
    });
    await expect(createPgProcessorStore(pool).cleanup()).rejects.toThrow("no valid count");
  });
});

describe("local processor command options", () => {
  it("needs exactly one of --once / --loop", () => {
    expect(parseProcessorArgs(["--once"])).toEqual({ once: true, intervalSeconds: 5 });
    expect(parseProcessorArgs(["--loop", "--interval=30"])).toEqual({
      once: false,
      intervalSeconds: 30,
    });
    expect(() => parseProcessorArgs([])).toThrow("Choose --once or --loop");
    expect(() => parseProcessorArgs(["--once", "--loop"])).toThrow("not both");
    expect(() => parseProcessorArgs(["--loop", "--interval=0"])).toThrow("1 to 300");
    expect(() => parseProcessorArgs(["--nope"])).toThrow("Unknown option");
    expect(PROCESSOR_USAGE).toContain("--once");
  });

  it("--cleanup is a mode of its own and cannot be combined", () => {
    expect(parseProcessorArgs(["--cleanup"])).toEqual({ cleanup: true });
    for (const other of ["--once", "--loop", "--interval=30", "--nope", "--cleanup"]) {
      expect(() => parseProcessorArgs(["--cleanup", other])).toThrow("cannot be combined");
      expect(() => parseProcessorArgs([other, "--cleanup"])).toThrow("cannot be combined");
    }
    expect(() => parseProcessorArgs(["--cleanup=1"])).toThrow("Unknown option");
    expect(PROCESSOR_USAGE).toContain("--cleanup");
  });

  it("refuses production, missing or remote databases, without echoing the URL", () => {
    const url = "postgres://credentialtrack_integration_processor:PASSWORD@localhost:5432/ct";
    expect(localProcessorDatabaseUrl({ INTEGRATIONS_PROCESSOR_DATABASE_URL: url })).toBe(url);
    const refused = [
      { NODE_ENV: "production", INTEGRATIONS_PROCESSOR_DATABASE_URL: url },
      {},
      { INTEGRATIONS_PROCESSOR_DATABASE_URL: "not a url" },
      { INTEGRATIONS_PROCESSOR_DATABASE_URL: "mysql://u:PASSWORD@localhost/x" },
      { INTEGRATIONS_PROCESSOR_DATABASE_URL: "postgres://u:PASSWORD@db.example.com/x" },
    ];
    for (const env of refused) {
      let message = "";
      try {
        localProcessorDatabaseUrl(env);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("PASSWORD");
    }
  });
});

describe("runRetentionCleanup", () => {
  const NONE = {
    payloadsPurged: 0,
    eventsDeleted: 0,
    idempotencyKeysDeleted: 0,
    secretsRetired: 0,
  };

  async function run(answer: Partial<CleanupCounts> | Error) {
    const { lines, log } = capture();
    let calls = 0;
    const cleanup = async () => {
      calls++;
      if (answer instanceof Error) throw answer;
      return { ...NONE, ...answer };
    };
    const ok = await runRetentionCleanup({ store: { cleanup }, log });
    return { ok, calls, lines };
  }

  it("reports every category, zeros too, after one call", async () => {
    const counts = { payloadsPurged: 4999, eventsDeleted: 2, secretsRetired: 1 };
    expect(await run(counts)).toEqual({
      ok: true,
      calls: 1,
      lines: [
        { level: "info", message: "Retention clean-up finished", fields: { ...NONE, ...counts } },
      ],
    });
  });

  it("warns at the batch limit, names the category and does not call again", async () => {
    const one = await run({ payloadsPurged: CLEANUP_BATCH_LIMIT });
    expect(one).toMatchObject({ ok: true, calls: 1 });
    expect(one.lines).toHaveLength(2);
    expect(one.lines[1]).toEqual({
      level: "warn",
      message: "Batch limit reached: more records may be waiting. Run the clean-up again",
      fields: { batchLimit: 5000, atLimit: ["payloadsPurged"] },
    });
    const both = await run({ payloadsPurged: 5000, eventsDeleted: 5000 });
    expect(both.lines[1].fields.atLimit).toEqual(["payloadsPurged", "eventsDeleted"]);
  });

  it("keys and secrets have no batch limit in SQL, so a high count is no warning", async () => {
    const { lines } = await run({ idempotencyKeysDeleted: 6000, secretsRetired: 5000 });
    expect(lines).toHaveLength(1);
  });

  it("a failure is reported with codes only and is not retried", async () => {
    const failed = await run(pgError("57014", "Key (key)=(SECRET) canceling statement"));
    expect(failed).toMatchObject({ ok: false, calls: 1 });
    expect(failed.lines).toEqual([
      {
        level: "error",
        message: "Retention clean-up failed or could not be confirmed. It can be run again safely",
        fields: { code: "statement_timeout", sqlstate: "57014" },
      },
    ]);
    expect((await run(new Error("SECRET"))).lines[0].fields).toEqual({ code: "internal" });
  });

  it("a wrong database role is thrown, not logged as an ordinary failure", async () => {
    await expect(run(new ProcessorRoleError())).rejects.toBeInstanceOf(ProcessorRoleError);
  });
});
