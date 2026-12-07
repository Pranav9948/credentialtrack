import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stage 12.6: the local worker inside the web process (src/server/exports/local-worker.ts) -
 * nothing while file storage is off, no claim while no builder is registered, the retention
 * clean-up at most every 10 minutes, and never throwing.
 */
const queries: string[] = [];
let storageOn = true;
let queryFails = false;
const client = {
  query: vi.fn(async (text: string) => {
    queries.push(text);
    if (queryFails) throw Object.assign(new Error("down"), { code: "ECONNREFUSED" });
    return { rows: [] };
  }),
  connect: vi.fn(),
};
vi.mock("@/server/db/client", () => ({ getDb: () => ({ $client: client }) }));
vi.mock("@/server/storage/config", () => ({
  getFileStorage: () => (storageOn ? { put: vi.fn(), delete: vi.fn() } : null),
}));

const { runExportWorkOnce, scheduleExportWork, resetExportWorkerForTests } =
  await import("@/server/exports/local-worker");

beforeEach(() => {
  queries.length = 0;
  storageOn = true;
  queryFails = false;
  resetExportWorkerForTests();
});

describe("runExportWorkOnce", () => {
  it("file storage off: nothing at all", async () => {
    storageOn = false;
    expect(await runExportWorkOnce()).toEqual({ worker: null, cleanup: null });
    expect(queries).toEqual([]);
  });

  it("no builders: no claim; the clean-up still runs", async () => {
    const r = await runExportWorkOnce({ builders: {}, now: () => 1e12 });
    expect(r.worker).toBeNull();
    expect(r.cleanup).toMatchObject({ stoppedBecause: "done" });
    expect(queries.some((q) => q.includes("claim_report_export"))).toBe(false);
    expect(queries.some((q) => q.includes("expire_report_exports"))).toBe(true);
  });

  it("with a builder: claims (only its types)", async () => {
    const r = await runExportWorkOnce({ builders: { cohorts: vi.fn() }, now: () => 1e12 });
    expect(r.worker).toMatchObject({ stoppedBecause: "idle", claimed: 0 });
    expect(queries.filter((q) => q.includes("claim_report_export"))).toHaveLength(1);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("claim_report_export"), [
      ["cohorts"],
      null,
    ]);
  });

  it("the clean-up runs at most every 10 minutes (unless forced)", async () => {
    let t = 1e12;
    const now = () => t;
    expect((await runExportWorkOnce({ now })).cleanup).not.toBeNull();
    t += 9 * 60_000;
    expect((await runExportWorkOnce({ now })).cleanup).toBeNull();
    expect((await runExportWorkOnce({ now, forceCleanup: true })).cleanup).not.toBeNull();
    t += 10 * 60_000 + 1;
    expect((await runExportWorkOnce({ now })).cleanup).not.toBeNull();
  });

  it("a database outage never throws", async () => {
    queryFails = true;
    const r = await runExportWorkOnce({ builders: { cohorts: vi.fn() }, forceCleanup: true });
    expect(r.worker).toMatchObject({ stoppedBecause: "error" });
    expect(r.cleanup).toMatchObject({ stoppedBecause: "error" });
  });
});

describe("scheduleExportWork", () => {
  it("outside a request it runs in the background and never throws", async () => {
    expect(() => scheduleExportWork()).not.toThrow();
    await vi.waitFor(() =>
      expect(queries.some((q) => q.includes("expire_report_exports"))).toBe(true),
    );
  });
});
