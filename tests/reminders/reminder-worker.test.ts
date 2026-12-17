import { describe, expect, it, vi } from "vitest";
import { AwsConfigError } from "@/lambda/aws-runtime";
import { END_MARGIN_MS, createReminderHandler, handler } from "@/lambda/reminders";
import {
  createPgReminderStore,
  reminderPoolConfig,
  runReminders,
  toReminderCounts,
  type ReminderCounts,
  type ReminderStore,
} from "@/server/reminders/worker";
import { notificationHref } from "@/server/training/notifications";
import { localDatabaseUrl } from "../../scripts/reminders/local-database.mts";

/** Stage 15: the reminder runner and its Lambda, without a database or AWS. */
const SECRET = "postgres://app:hidden@db/x learner@example.com";
const batch = (checked: number, over: Partial<ReminderCounts> = {}): ReminderCounts => ({
  checked,
  created: checked,
  certificateExpiry: checked,
  cohortEnding: 0,
  skipped: 0,
  ...over,
});
const dbError = (code: string) => Object.assign(new Error(SECRET), { code });

function setup(results: (ReminderCounts | Error)[]) {
  const createBatch = vi.fn<ReminderStore["createBatch"]>(async () => {
    const next = results.shift();
    if (!next) throw new Error("one call too many");
    if (next instanceof Error) throw next;
    return next;
  });
  const lines: unknown[] = [];
  const write = (...args: unknown[]) => void lines.push(args);
  const sleep = vi.fn(async () => undefined);
  const log = { info: write, warn: write, error: write };
  return { store: { createBatch }, log, sleep, text: () => JSON.stringify(lines) };
}

describe("reminder runner", () => {
  it("repeats full batches until one is not full, and adds up the counts", async () => {
    const t = setup([
      batch(2),
      batch(2, { certificateExpiry: 0, cohortEnding: 2 }),
      batch(1, { created: 0, certificateExpiry: 0 }),
    ]);
    expect(await runReminders(t, { batchSize: 2 })).toEqual({
      checked: 5,
      created: 4,
      certificateExpiry: 2,
      cohortEnding: 2,
      skipped: 0,
      batches: 3,
      retries: 0,
      stopped: "done",
    });
    expect(t.store.createBatch).toHaveBeenCalledWith(2);
  });

  it.each([
    ["deadlock", dbError("40P01")],
    ["lock timeout", dbError("55P03")],
    ["shutdown of the database", dbError("57P01")],
    ["lost connection", new Error("Connection terminated unexpectedly")],
    ["refused connection", dbError("ECONNREFUSED")],
  ])("tries again after a short database problem: %s", async (_name, error) => {
    const t = setup([error, error, batch(1)]);
    const result = await runReminders(t, { batchSize: 5, sleep: t.sleep });
    expect(result).toMatchObject({ stopped: "done", created: 1, retries: 2 });
    expect(t.sleep.mock.calls).toEqual([[1000], [5000]]);
    expect(t.text()).not.toContain("hidden");
  });

  it("gives up after three tries, keeps the counts and logs no error text", async () => {
    const t = setup([batch(5), ...Array.from({ length: 3 }, () => dbError("08006"))]);
    const result = await runReminders(t, { batchSize: 5, sleep: t.sleep });
    expect(result).toMatchObject({ stopped: "error", created: 5, batches: 1, retries: 2 });
    expect(t.text()).toContain("db_unavailable");
    expect(t.text()).not.toContain('"stopped":"done"');
    expect(t.text()).not.toMatch(/hidden|example\.com/);
  });

  it("each call has its own three tries", async () => {
    const e = dbError("40P01");
    const t = setup([e, e, batch(5), e, e, batch(0)]);
    const result = await runReminders(t, { batchSize: 5, sleep: t.sleep });
    expect(result).toMatchObject({ stopped: "done", retries: 4 });
  });

  it.each([
    ["a missing function", dbError("42883")],
    ["a missing right", dbError("42501")],
    ["an unexpected answer", new Error(SECRET)],
  ])("does not try again after %s", async (_name, error) => {
    const t = setup([error]);
    expect(await runReminders(t, { sleep: t.sleep })).toMatchObject({ stopped: "error" });
    expect(t.sleep).not.toHaveBeenCalled();
    expect(t.text()).not.toContain("hidden");
  });

  it("goes on after a skipped reminder, but never circles around skipped ones", async () => {
    const t = setup([batch(3, { created: 2, skipped: 1 }), batch(1, { created: 0, skipped: 1 })]);
    expect(await runReminders(t, { batchSize: 3 })).toMatchObject({
      stopped: "skipped",
      batches: 2,
      created: 2,
    });
    const stuck = setup([batch(3, { created: 0, skipped: 3 })]);
    expect(await runReminders(stuck, { batchSize: 3 })).toMatchObject({ stopped: "skipped" });
  });

  it("stops at the batch limit and when the time is used; also before a wait that is too long", async () => {
    const limited = setup([batch(1), batch(1)]);
    expect(await runReminders(limited, { batchSize: 1, maxBatches: 2 })).toMatchObject({
      stopped: "max_batches",
    });
    let clock = 0;
    const slow = setup([batch(1), batch(1)]);
    const now = () => (clock += 40);
    expect(await runReminders(slow, { batchSize: 1, budgetMs: 100, now })).toMatchObject({
      stopped: "budget",
      batches: 2,
    });
    const late = setup([dbError("40P01")]);
    const result = await runReminders(late, { budgetMs: 500, now: () => 0, sleep: late.sleep });
    expect(result.stopped).toBe("error");
    expect(late.sleep).not.toHaveBeenCalled();
  });

  it("accepts only whole counts from the database", async () => {
    const row = { checked: 1, created: 1, certificate_expiry: 0, cohort_ending: 1, skipped: 0 };
    expect(toReminderCounts(row)).toEqual(batch(1, { certificateExpiry: 0, cohortEnding: 1 }));
    for (const bad of [undefined, {}, { ...row, created: "1" }, { ...row, skipped: -1 }]) {
      expect(() => toReminderCounts(bad)).toThrow("Unexpected result");
    }
    const query = vi.fn(async () => ({ rows: [row] }));
    await createPgReminderStore({ query } as never).createBatch(7);
    expect(query).toHaveBeenCalledWith("SELECT * FROM app.create_due_reminders($1)", [7]);
  });

  it("uses one connection, and PostgreSQL's time limit ends before the driver's", () => {
    const c = reminderPoolConfig("postgres://x");
    expect(c.max).toBe(1);
    expect(c.statement_timeout).toBeLessThan(c.query_timeout!);
    expect(c.query_timeout).toBeLessThan(END_MARGIN_MS);
  });
});

describe("reminder Lambda", () => {
  it("creates what is due and returns the counts", async () => {
    const t = setup([batch(2)]);
    const run = createReminderHandler({ getStore: async () => t.store, log: t.log });
    expect(await run({}, { getRemainingTimeInMillis: () => 180_000 })).toMatchObject({
      stopped: "done",
      created: 2,
    });
  });
  it("starts no call when only the time for the end is left", async () => {
    const t = setup([]);
    const run = createReminderHandler({ getStore: async () => t.store, log: t.log });
    const context = { getRemainingTimeInMillis: () => END_MARGIN_MS };
    expect(await run({}, context)).toMatchObject({ stopped: "budget", batches: 0 });
  });
  it("a failed run and a failed start end with fixed texts, so that AWS sees them", async () => {
    const t = setup([dbError("42883")]);
    const run = createReminderHandler({ getStore: async () => t.store, log: t.log });
    await expect(run()).rejects.toThrow(/^The reminder job failed$/);
    for (const error of [new AwsConfigError("DB_SECRET_ARN", SECRET), new Error(SECRET)]) {
      const start = createReminderHandler({ getStore: () => Promise.reject(error), log: t.log });
      await expect(start()).rejects.toThrow(/^The reminder job cannot start$/);
    }
    expect(t.text()).toContain("DB_SECRET_ARN");
    expect(t.text()).not.toMatch(/hidden|example\.com/);
  });
  it("the real handler needs its settings", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await expect(handler()).rejects.toThrow("The reminder job cannot start");
    vi.unstubAllEnvs();
  });
});

describe("links and local command", () => {
  it("reminders lead to the learner's own pages", () => {
    const href = (kind: "certificate_expiry" | "cohort_ending") =>
      notificationHref("acme", { kind, requestId: null });
    expect(href("certificate_expiry")).toBe("/org/acme/my-certificates");
    expect(href("cohort_ending")).toBe("/org/acme/my-training");
  });
  it("the local command refuses production and other machines, without naming the address", () => {
    const local = "postgres://app:hidden@localhost:5432/credentialtrack";
    expect(localDatabaseUrl({ DATABASE_URL: local })).toBe(local);
    const refused = [
      { DATABASE_URL: local, NODE_ENV: "production" },
      { DATABASE_URL: "postgres://app:hidden@db.example.com/x" },
      { DATABASE_URL: "mysql://app:hidden@localhost/x" },
      { DATABASE_URL: "hidden" },
      {},
    ];
    for (const env of refused) {
      let message = "";
      try {
        localDatabaseUrl(env);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toMatch(/hidden|example/);
    }
  });
});
