import { describe, expect, it } from "vitest";
import {
  ExpiryRunError,
  createHandler,
  createPgExpiryStore,
  defaultPool,
  jsonLogger,
  lambdaPoolConfig,
  runExpiryFlagging,
  safeError,
  toBatchCounts,
  type BatchCounts,
  type ExpiryStore,
} from "@/lambda/certificate-expiry";

/**
 * Stage 11.8: the scheduled expiry job's logic, without AWS or a database (fake store). The real
 * database behaviour is tested in tests/db/certificate-expiry.test.ts.
 */
const batch = (flagged: number, f: Partial<BatchCounts> = {}): BatchCounts => ({
  flagged,
  expiring90: 0,
  expiring60: 0,
  expiring30: flagged,
  expired: 0,
  ...f,
});

function fakeStore(results: (BatchCounts | Error)[]) {
  const sizes: number[] = [];
  const store: ExpiryStore = {
    async flagBatch(size) {
      sizes.push(size);
      const next = results.shift() ?? batch(0);
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { store, sizes };
}

function captured() {
  const lines: Record<string, unknown>[] = [];
  return { lines, log: jsonLogger((l) => lines.push(JSON.parse(l))) };
}

describe("runExpiryFlagging", () => {
  it("runs batches until one is not full, adding up the counts", async () => {
    const { store, sizes } = fakeStore([
      batch(3, { expiring30: 1, expiring60: 1, expired: 1 }),
      batch(3),
      batch(1),
    ]);
    const { lines, log } = captured();
    const s = await runExpiryFlagging(store, log, { batchSize: 3 });
    expect(sizes).toEqual([3, 3, 3]);
    expect(s).toEqual({
      status: "complete",
      stoppedBecause: "done",
      batches: 3,
      totals: { flagged: 7, expiring90: 0, expiring60: 1, expiring30: 5, expired: 1 },
    });
    expect(lines.at(-1)).toMatchObject({
      level: "info",
      msg: "Certificate expiry processing complete",
    });
  });

  it("empty: one batch, zero counts, complete", async () => {
    const { store } = fakeStore([batch(0)]);
    const s = await runExpiryFlagging(store, captured().log);
    expect(s).toMatchObject({ status: "complete", batches: 1, totals: { flagged: 0 } });
  });

  it("stops at the batch limit (incomplete; the next run continues)", async () => {
    const { store, sizes } = fakeStore([batch(2), batch(2), batch(2)]);
    const s = await runExpiryFlagging(store, captured().log, { batchSize: 2, maxBatches: 2 });
    expect(sizes).toHaveLength(2);
    expect(s).toMatchObject({ status: "incomplete", stoppedBecause: "max-batches", batches: 2 });
  });

  it("does not start a batch when too little time is left", async () => {
    let left = 100_000;
    const { store, sizes } = fakeStore([batch(5), batch(5), batch(5)]);
    const store2: ExpiryStore = {
      flagBatch: async (n) => {
        left -= 50_000;
        return store.flagBatch(n);
      },
    };
    const s = await runExpiryFlagging(store2, captured().log, {
      batchSize: 5,
      remainingMs: () => left,
      minRemainingMs: 15_000,
    });
    expect(sizes).toHaveLength(2);
    expect(s).toMatchObject({ status: "incomplete", stoppedBecause: "time", batches: 2 });
  });

  it("a failing batch: logs safely, keeps the earlier counts, throws ExpiryRunError", async () => {
    const secret = Object.assign(
      new Error("password authentication failed for user x at db.internal"),
      {
        code: "28P01",
      },
    );
    const { store } = fakeStore([batch(4), secret]);
    const { lines, log } = captured();
    const error = await runExpiryFlagging(store, log, { batchSize: 4 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExpiryRunError);
    expect((error as ExpiryRunError).summary).toMatchObject({
      status: "incomplete",
      stoppedBecause: "error",
      batches: 1,
      totals: { flagged: 4 },
    });
    expect((error as ExpiryRunError).cause).toBe(secret);
    const text = JSON.stringify(lines);
    expect(text).not.toContain("password");
    expect(text).not.toContain("db.internal");
    expect(lines.at(-1)).toMatchObject({ level: "error", err: { name: "Error", code: "28P01" } });
  });

  it("refuses invalid options before touching the database", async () => {
    const { store, sizes } = fakeStore([]);
    for (const batchSize of [0, 1001, 1.5]) {
      await expect(runExpiryFlagging(store, captured().log, { batchSize })).rejects.toThrow(
        RangeError,
      );
    }
    await expect(runExpiryFlagging(store, captured().log, { maxBatches: 0 })).rejects.toThrow(
      RangeError,
    );
    expect(sizes).toEqual([]);
  });
});

describe("helpers", () => {
  it("safeError: name and a code only, never the message", () => {
    expect(safeError(Object.assign(new Error("secret host"), { code: "ECONNREFUSED" }))).toEqual({
      name: "Error",
      code: "ECONNREFUSED",
    });
    expect(safeError(Object.assign(new TypeError("x"), { code: "has spaces and secret" }))).toEqual(
      { name: "TypeError" },
    );
    expect(safeError("boom")).toEqual({ name: "unknown" });
  });

  it("toBatchCounts: non-negative integers that add up; anything else is refused", () => {
    expect(
      toBatchCounts({ flagged: 3, expiring_90: 1, expiring_60: 1, expiring_30: 0, expired: 1 }),
    ).toEqual({ flagged: 3, expiring90: 1, expiring60: 1, expiring30: 0, expired: 1 });
    for (const bad of [
      null,
      {},
      { flagged: -1, expiring_90: 0, expiring_60: 0, expiring_30: 0, expired: 0 },
      { flagged: 2, expiring_90: 1, expiring_60: 0, expiring_30: 0, expired: 0 },
      { flagged: "x", expiring_90: 0, expiring_60: 0, expiring_30: 0, expired: 0 },
    ]) {
      expect(() => toBatchCounts(bad)).toThrow("Unexpected result");
    }
  });

  it("the pg store sends one statement with the batch size and checks the row count", async () => {
    const calls: unknown[][] = [];
    const store = createPgExpiryStore({
      query: (async (text: string, values: unknown[]) => {
        calls.push([text, values]);
        return {
          rows: [{ flagged: 0, expiring_90: 0, expiring_60: 0, expiring_30: 0, expired: 0 }],
        };
      }) as never,
    });
    expect((await store.flagBatch(250)).flagged).toBe(0);
    expect(calls).toEqual([["SELECT * FROM app.flag_certificate_expiry($1)", [250]]]);
    const empty = createPgExpiryStore({ query: (async () => ({ rows: [] })) as never });
    await expect(empty.flagBatch(1)).rejects.toThrow("Unexpected result");
  });

  it("pool settings: one connection, timeouts, its own application name", () => {
    expect(lambdaPoolConfig("postgres://u:p@h/db")).toMatchObject({
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 60_000,
      application_name: "credentialtrack-expiry-job",
    });
  });

  it("jsonLogger writes one JSON object per line with level, time and message", () => {
    const out: string[] = [];
    jsonLogger((l) => out.push(l)).warn({ batches: 2 }, "Stopped");
    expect(JSON.parse(out[0])).toMatchObject({ level: "warn", msg: "Stopped", batches: 2 });
    expect(JSON.parse(out[0]).time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe("handler", () => {
  it("missing DATABASE_URL: a clear configuration error, nothing secret logged", async () => {
    expect(() => defaultPool({})).toThrow("DATABASE_URL is not set");
    const { lines, log } = captured();
    const handler = createHandler({
      getPool: () => defaultPool({}),
      log,
    });
    await expect(handler({})).rejects.toThrow("DATABASE_URL is not set");
    expect(lines).toEqual([
      expect.objectContaining({
        level: "error",
        msg: "Configuration error",
        err: { name: "Error" },
      }),
    ]);
  });

  it("uses the Lambda context's remaining time", async () => {
    const { lines, log } = captured();
    const handler = createHandler({
      getPool: () => ({ query: (async () => ({ rows: [] })) as never }),
      log,
    });
    const s = await handler({}, { getRemainingTimeInMillis: () => 1000 });
    expect(s).toMatchObject({ status: "incomplete", stoppedBecause: "time", batches: 0 });
    expect(lines[0]).toMatchObject({ level: "warn" });
  });
});
