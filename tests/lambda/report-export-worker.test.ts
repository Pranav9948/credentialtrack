import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createCleanupHandler,
  createHandler,
  exportIdFromEvent,
  lambdaPoolConfig,
} from "@/lambda/report-export-worker";
import { EXPORT_LIMITS, exportMode, type WorkerFailureCode } from "@/lib/report-exports/model";
import {
  ExportBuildError,
  ExportStorageError,
  checkBuiltFile,
  failureCodeFor,
  jsonLogger,
  processNextExport,
  runExportCleanup,
  runExportWorker,
  safeError,
  type BuiltFile,
  type ClaimedExport,
  type ExportBuilders,
  type ExportFileStorage,
  type ExportJobStore,
  type Logger,
  type WorkerDeps,
} from "@/lib/report-exports/worker";

/**
 * Stage 12.6: the shared worker core and the Lambda handler, with an in-memory job store that
 * follows the database's rules (one claim token per claim, a lease, retries 1 min / 5 min, 3
 * attempts) and an in-memory storage. The real database functions are tested in
 * tests/db/report-exports.test.ts and end-to-end in tests/db/report-export-worker.test.ts.
 */

interface Job {
  id: string;
  type: ClaimedExport["reportType"];
  status: "queued" | "running" | "ready" | "failed" | "expired";
  attempts: number;
  token: string | null;
  claimedAt: number;
  nextAttemptAt: number;
  code?: string;
  key?: string;
  fileDeleted?: boolean;
}

const ORG = randomUUID();
const USER = randomUUID();
const SECRET_FILTER = "Zed Secretname";

function fakeStore(clock: { t: number }) {
  const jobs = new Map<string, Job>();
  const add = (type: Job["type"] = "learners") => {
    const id = randomUUID();
    jobs.set(id, {
      id,
      type,
      status: "queued",
      attempts: 0,
      token: null,
      claimedAt: 0,
      nextAttemptAt: 0,
    });
    return id;
  };
  const leaseOk = (j: Job) => clock.t - j.claimedAt < EXPORT_LIMITS.leaseMs;
  const current = (job: ClaimedExport) => {
    const j = jobs.get(job.exportId)!;
    return j.status === "running" && j.token === job.claimToken && leaseOk(j) ? j : null;
  };
  const store: ExportJobStore & { claims: number } = {
    claims: 0,
    async claim(types, exportId) {
      this.claims++;
      for (const j of jobs.values()) {
        if (exportId && j.id !== exportId) continue;
        if (!types.includes(j.type)) continue;
        const due =
          (j.status === "queued" && j.nextAttemptAt <= clock.t) ||
          (j.status === "running" && !leaseOk(j));
        if (!due) continue;
        if (j.status === "running" && j.attempts >= EXPORT_LIMITS.maxAttempts) {
          Object.assign(j, { status: "failed", code: "stale", token: null });
          continue;
        }
        Object.assign(j, {
          status: "running",
          attempts: j.attempts + 1,
          token: randomUUID(),
          claimedAt: clock.t,
        });
        return {
          exportId: j.id,
          claimToken: j.token!,
          attempt: j.attempts,
          organizationId: ORG,
          requestedByUserId: USER,
          requesterRole: "coordinator",
          scope: "organization",
          reportType: j.type,
          format: "csv",
          enrollmentId: null,
          parameters: { learner: SECRET_FILTER },
          createdAt: new Date(clock.t),
        };
      }
      return null;
    },
    async complete(job, _file, write) {
      const j = current(job);
      if (!j) return "lost";
      const key = `${ORG}/${randomUUID()}`;
      try {
        await write(key);
      } catch (error) {
        throw new ExportStorageError({ cause: error });
      }
      Object.assign(j, { status: "ready", token: null, key });
      return "ready";
    },
    async fail(job, code) {
      const j = current(job);
      if (!j) return null;
      if ((code === "storage_unavailable" || code === "database_unavailable") && j.attempts < 3) {
        const next = clock.t + EXPORT_LIMITS.retryDelaysMs[j.attempts - 1];
        Object.assign(j, { status: "queued", token: null, nextAttemptAt: next });
        return { status: "queued", nextAttemptAt: new Date(next) };
      }
      Object.assign(j, { status: "failed", token: null, code });
      return { status: "failed" };
    },
    async expire(batchSize) {
      for (const j of jobs.values())
        if (j.status === "ready" && j.key?.endsWith("old")) j.status = "expired";
      return [...jobs.values()]
        .filter((j) => j.status === "expired" && !j.fileDeleted)
        .slice(0, batchSize)
        .map((j) => ({ exportId: j.id, organizationId: ORG, storageKey: j.key! }));
    },
    async confirmDeleted(exportId, key) {
      const j = jobs.get(exportId)!;
      if (j.status !== "expired" || j.fileDeleted || j.key !== key) return false;
      j.fileDeleted = true;
      return true;
    },
  };
  return { store, jobs, add };
}

function memoryStorage() {
  const files = new Map<string, Uint8Array>();
  const storage: ExportFileStorage & {
    failPut: boolean;
    failDelete: boolean;
    files: typeof files;
  } = {
    files,
    failPut: false,
    failDelete: false,
    async put(key, bytes) {
      if (this.failPut)
        throw Object.assign(new Error(`disk full at /secret/${key}`), { code: "ENOSPC" });
      files.set(key, bytes);
    },
    async delete(key) {
      if (this.failDelete) throw new Error("storage down");
      files.delete(key);
    },
  };
  return storage;
}

function capture(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const l = jsonLogger((line) => lines.push(line));
  return Object.assign(l, { lines });
}

const csv = (rows = 2): BuiltFile => ({
  bytes: new TextEncoder().encode("a,b\n1,2\n"),
  rowCount: rows,
  contentType: "text/csv; charset=utf-8",
});

function setup(builders: ExportBuilders = { learners: async () => csv() }) {
  const clock = { t: 1_000_000 };
  const { store, jobs, add } = fakeStore(clock);
  const storage = memoryStorage();
  const log = capture();
  const deps: WorkerDeps = { store, storage, builders, log, now: () => clock.t };
  return { clock, store, jobs, add, storage, log, deps };
}

// ====================================================================== one job
describe("processNextExport", () => {
  it("success: claim, build, write the file under the database's key, ready", async () => {
    const { deps, add, jobs, storage } = setup();
    const id = add();
    const outcome = await processNextExport(deps);
    expect(outcome).toEqual({ kind: "ready", exportId: id, rows: 2, bytes: 8 });
    const j = jobs.get(id)!;
    expect(j.status).toBe("ready");
    expect(storage.files.get(j.key!)).toEqual(csv().bytes);
  });

  it("nothing due or no builders: idle, and no claim without builders", async () => {
    const a = setup();
    expect(await processNextExport(a.deps)).toEqual({ kind: "idle" });
    const b = setup({});
    b.add();
    expect(await processNextExport(b.deps)).toEqual({ kind: "idle" });
    expect(b.store.claims).toBe(0);
  });

  it("only claims the types it has builders for", async () => {
    const { deps, add, jobs } = setup();
    const cohorts = add("cohorts");
    expect(await processNextExport(deps)).toEqual({ kind: "idle" });
    expect(jobs.get(cohorts)!.status).toBe("queued");
  });

  it("the builder receives the requester and current role, never other users", async () => {
    const builder = vi.fn(async () => csv());
    const { deps, add } = setup({ learners: builder });
    add();
    await processNextExport(deps);
    expect(builder).toHaveBeenCalledTimes(1);
    const [job, ctx] = builder.mock.calls[0] as unknown as [ClaimedExport, { signal: AbortSignal }];
    expect(job).toMatchObject({
      requestedByUserId: USER,
      requesterRole: "coordinator",
      organizationId: ORG,
    });
    expect(ctx.signal.aborted).toBe(false);
  });

  it("two workers at once never process the same job", async () => {
    const builder = vi.fn(async () => csv());
    const { deps, add, jobs } = setup({ learners: builder });
    const id = add();
    const [a, b] = await Promise.all([processNextExport(deps), processNextExport(deps)]);
    expect([a.kind, b.kind].sort()).toEqual(["idle", "ready"]);
    expect(builder).toHaveBeenCalledTimes(1);
    expect(jobs.get(id)!.attempts).toBe(1);
  });

  it("temporary failure: retried after 1 minute, then 5 minutes, then final", async () => {
    const { deps, add, jobs, storage, clock } = setup();
    const id = add();
    storage.failPut = true;
    expect(await processNextExport(deps)).toEqual({
      kind: "retry",
      exportId: id,
      code: "storage_unavailable",
    });
    expect(jobs.get(id)!.nextAttemptAt - clock.t).toBe(60_000);
    expect(await processNextExport(deps)).toEqual({ kind: "idle" }); // not due yet
    clock.t += 60_000;
    expect((await processNextExport(deps)).kind).toBe("retry");
    expect(jobs.get(id)!.nextAttemptAt - clock.t).toBe(300_000);
    clock.t += 300_000;
    expect(await processNextExport(deps)).toEqual({
      kind: "failed",
      exportId: id,
      code: "storage_unavailable",
    });
    expect(jobs.get(id)).toMatchObject({ status: "failed", attempts: 3 });
    clock.t += 3_600_000;
    expect(await processNextExport(deps)).toEqual({ kind: "idle" });
  });

  it("a temporary failure that recovers: ready on the next attempt", async () => {
    const { deps, add, jobs, storage, clock } = setup();
    const id = add();
    storage.failPut = true;
    await processNextExport(deps);
    storage.failPut = false;
    clock.t += 60_000;
    expect((await processNextExport(deps)).kind).toBe("ready");
    expect(jobs.get(id)).toMatchObject({ status: "ready", attempts: 2 });
  });

  it("permanent failures are final at once with a safe code", async () => {
    const cases: [() => Promise<BuiltFile>, WorkerFailureCode][] = [
      [async () => Promise.reject(new ExportBuildError("too_many_rows")), "too_many_rows"],
      [
        async () => Promise.reject(Object.assign(new Error("denied"), { code: "42501" })),
        "permission_lost",
      ],
      [async () => Promise.reject(new Error(`boom ${SECRET_FILTER}`)), "internal"],
      [async () => csv(EXPORT_LIMITS.backgroundMaxRows + 1), "too_many_rows"],
      [
        async () => ({ ...csv(), bytes: new Uint8Array(EXPORT_LIMITS.maxBytes.csv + 1) }),
        "too_large",
      ],
      [async () => ({ ...csv(), bytes: new Uint8Array(0) }), "internal"],
      [async () => ({ ...csv(), contentType: "text/html\nx" }), "internal"],
    ];
    for (const [build, code] of cases) {
      const { deps, add, jobs, storage } = setup({ learners: build });
      const id = add();
      expect(await processNextExport(deps)).toEqual({ kind: "failed", exportId: id, code });
      expect(jobs.get(id)).toMatchObject({ status: "failed", code, attempts: 1 });
      expect(storage.files.size).toBe(0);
    }
  });

  it("a database outage while building is temporary (retried)", async () => {
    const { deps, add } = setup({
      learners: async () => Promise.reject(Object.assign(new Error("x"), { code: "ECONNREFUSED" })),
    });
    add();
    expect((await processNextExport(deps)).kind).toBe("retry");
  });

  it("a build that outlives the lease is stopped (timeout) and the signal aborts", async () => {
    vi.useFakeTimers();
    try {
      let seen: AbortSignal | undefined;
      const { deps, add, jobs } = setup({
        learners: ({}, { signal }) =>
          new Promise((_, reject) => {
            seen = signal;
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      });
      const id = add();
      const pending = processNextExport(deps, { leaseMarginMs: 60_000 });
      await vi.advanceTimersByTimeAsync(EXPORT_LIMITS.leaseMs - 60_000);
      expect(await pending).toEqual({ kind: "failed", exportId: id, code: "timeout" });
      expect(seen?.aborted).toBe(true);
      expect(jobs.get(id)!.code).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a caller deadline (Lambda time) stops the build earlier than the lease", async () => {
    vi.useFakeTimers();
    try {
      const { deps, add, clock } = setup({
        learners: ({}, { signal }) =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("x"))),
          ),
      });
      add();
      const pending = processNextExport(deps, { deadline: clock.t + 5_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await pending).kind).toBe("failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a stale worker (lease expired, job taken over) cannot complete: lost, file discarded", async () => {
    const { deps, add, jobs, clock, storage } = setup();
    const id = add();
    let release!: () => void;
    const slow: ExportBuilders = {
      learners: () =>
        new Promise((resolve) => {
          release = () => resolve(csv());
        }),
    };
    const stale = processNextExport({ ...deps, builders: slow }, { leaseMarginMs: -1e9 }); // no abort
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    clock.t += EXPORT_LIMITS.leaseMs + 1; // the worker "hung"; the lease ran out
    expect((await processNextExport(deps)).kind).toBe("ready"); // another worker takes over
    const key = jobs.get(id)!.key;
    release();
    expect(await stale).toEqual({ kind: "lost", exportId: id });
    expect(jobs.get(id)).toMatchObject({ status: "ready", key, attempts: 2 });
    expect(storage.files.size).toBe(1);
  });

  it("crash recovery: a job abandoned by a crashed worker is taken over after the lease", async () => {
    const { deps, add, jobs, clock, store } = setup();
    const id = add();
    await store.claim(["learners"]); // the "crashed" worker claimed and vanished
    expect(await processNextExport(deps)).toEqual({ kind: "idle" });
    clock.t += EXPORT_LIMITS.leaseMs;
    expect((await processNextExport(deps)).kind).toBe("ready");
    expect(jobs.get(id)!.attempts).toBe(2);
  });

  it("after 3 abandoned attempts the job fails as stale (never retried forever)", async () => {
    const { deps, add, jobs, clock, store } = setup();
    const id = add();
    for (let i = 0; i < 3; i++) {
      await store.claim(["learners"]);
      clock.t += EXPORT_LIMITS.leaseMs;
    }
    expect(await processNextExport(deps)).toEqual({ kind: "idle" });
    expect(jobs.get(id)).toMatchObject({ status: "failed", code: "stale", attempts: 3 });
  });

  it("duplicate completion: the second result of the same claim is lost", async () => {
    const { deps, add, store } = setup();
    add();
    const job = (await store.claim(["learners"]))!;
    const write = vi.fn(async () => {});
    const file = { rowCount: 1, sizeBytes: 1, sha256: "a".repeat(64) };
    expect(await store.complete(job, file, write)).toBe("ready");
    expect(await store.complete(job, file, write)).toBe("lost");
    expect(write).toHaveBeenCalledTimes(1);
    expect(await store.fail(job, "internal")).toBeNull();
    void deps;
  });

  it("a write that fails after the key was given removes the partial file", async () => {
    const { deps, add, storage } = setup();
    add();
    const deleted: string[] = [];
    deps.storage = {
      put: async (key) => {
        storage.files.set(key, new Uint8Array(1)); // partly written
        throw new Error("connection reset");
      },
      delete: async (key) => {
        deleted.push(key);
        storage.files.delete(key);
      },
    };
    expect((await processNextExport(deps)).kind).toBe("retry");
    expect(deleted).toHaveLength(1);
    expect(storage.files.size).toBe(0);
  });

  it("store failures never throw: error outcome", async () => {
    const { deps, add } = setup();
    add();
    deps.store = { ...deps.store, claim: async () => Promise.reject(new Error("db down")) };
    expect(await processNextExport(deps)).toEqual({ kind: "error" });
  });
});

// ====================================================================== many jobs
describe("runExportWorker", () => {
  it("processes due jobs until none is left", async () => {
    const { deps, add } = setup();
    add();
    add();
    add();
    expect(await runExportWorker(deps)).toMatchObject({
      stoppedBecause: "idle",
      claimed: 3,
      ready: 3,
    });
  });

  it("bounded: max jobs, remaining time and a specific export", async () => {
    const a = setup();
    for (let i = 0; i < 4; i++) a.add();
    expect(await runExportWorker(a.deps, { maxJobs: 2 })).toMatchObject({
      stoppedBecause: "max-jobs",
      claimed: 2,
    });

    const b = setup();
    b.add();
    expect(
      await runExportWorker(b.deps, { remainingMs: () => 30_000, minRemainingMs: 60_000 }),
    ).toMatchObject({
      stoppedBecause: "time",
      claimed: 0,
    });

    const c = setup();
    c.add();
    const target = c.add();
    const s = await runExportWorker(c.deps, { exportId: target });
    expect(s).toMatchObject({ claimed: 1, ready: 1 });
    expect(c.jobs.get(target)!.status).toBe("ready");
    expect([...c.jobs.values()].filter((j) => j.status === "queued")).toHaveLength(1);
    await expect(runExportWorker(c.deps, { maxJobs: 0 })).rejects.toThrow(RangeError);
  });

  it("graceful shutdown: the current job finishes, no new job is claimed", async () => {
    const shutdown = new AbortController();
    const { deps, add, jobs } = setup({
      learners: async () => {
        shutdown.abort(); // SIGTERM arrives during the build
        return csv();
      },
    });
    const first = add();
    const second = add();
    expect(await runExportWorker(deps, { signal: shutdown.signal })).toMatchObject({
      stoppedBecause: "shutdown",
      claimed: 1,
      ready: 1,
    });
    expect(jobs.get(first)!.status).toBe("ready");
    expect(jobs.get(second)!.status).toBe("queued");
  });

  it("one failing job does not stop the others; a failing database stops the run", async () => {
    let n = 0;
    const { deps, add } = setup({
      learners: async () => (++n === 1 ? Promise.reject(new Error("x")) : csv()),
    });
    add();
    add();
    expect(await runExportWorker(deps)).toMatchObject({
      stoppedBecause: "idle",
      failed: 1,
      ready: 1,
    });
    deps.store = { ...deps.store, claim: async () => Promise.reject(new Error("down")) };
    expect(await runExportWorker(deps)).toMatchObject({ stoppedBecause: "error", errors: 1 });
  });
});

// ====================================================================== clean-up
describe("runExportCleanup", () => {
  async function withFiles(count: number) {
    const s = setup();
    for (let i = 0; i < count; i++) {
      const id = s.add();
      const key = `${ORG}/${randomUUID()}old`;
      Object.assign(s.jobs.get(id)!, { status: "ready", key });
      s.storage.files.set(key, new Uint8Array(1));
    }
    return s;
  }

  it("expires, deletes the files, confirms each deletion; idempotent", async () => {
    const { deps, storage, jobs } = await withFiles(3);
    expect(await runExportCleanup(deps)).toEqual({
      batches: 1,
      deleted: 3,
      deleteFailures: 0,
      stoppedBecause: "done",
    });
    expect(storage.files.size).toBe(0);
    expect([...jobs.values()].every((j) => j.status === "expired" && j.fileDeleted)).toBe(true);
    expect(await runExportCleanup(deps)).toEqual({
      batches: 1,
      deleted: 0,
      deleteFailures: 0,
      stoppedBecause: "done",
    });
  });

  it("works in batches", async () => {
    const { deps } = await withFiles(5);
    expect(await runExportCleanup(deps, { batchSize: 2 })).toMatchObject({
      batches: 3,
      deleted: 5,
    });
    const more = await withFiles(5);
    expect(await runExportCleanup(more.deps, { batchSize: 2, maxBatches: 1 })).toMatchObject({
      stoppedBecause: "max-batches",
      deleted: 2,
    });
  });

  it("a failed deletion is not confirmed and is retried next run", async () => {
    const { deps, storage, jobs } = await withFiles(2);
    storage.failDelete = true;
    expect(await runExportCleanup(deps, { batchSize: 2 })).toMatchObject({
      deleted: 0,
      deleteFailures: 2,
      stoppedBecause: "storage-failing",
    });
    expect([...jobs.values()].some((j) => j.fileDeleted)).toBe(false);
    storage.failDelete = false;
    expect(await runExportCleanup(deps)).toMatchObject({ deleted: 2, stoppedBecause: "done" });
  });

  it("a database error stops the clean-up without throwing", async () => {
    const { deps } = await withFiles(1);
    deps.store = { ...deps.store, expire: async () => Promise.reject(new Error("down")) };
    expect(await runExportCleanup(deps)).toMatchObject({ stoppedBecause: "error", batches: 0 });
    await expect(runExportCleanup(deps, { batchSize: 0 })).rejects.toThrow(RangeError);
  });
});

// ====================================================================== logging
describe("safe logging", () => {
  it("logs ids, types, counts and codes - never filters, keys, paths or messages", async () => {
    const { deps, add, log } = setup({
      learners: async () => Promise.reject(new Error(`${SECRET_FILTER}`)),
    });
    add();
    await runExportWorker(deps);
    const ok = setup();
    ok.add();
    ok.storage.failPut = true;
    await runExportWorker(ok.deps);
    const all = [...log.lines, ...ok.log.lines];
    expect(all.length).toBeGreaterThan(3);
    for (const line of all) {
      const parsed = JSON.parse(line);
      expect(parsed.level).toMatch(/^(info|warn|error)$/);
      expect(line).not.toContain(SECRET_FILTER);
      expect(line).not.toContain(ORG + "/");
      expect(line).not.toContain("/secret/");
      expect(line).not.toContain("parameters");
    }
    const okLog = ok.log.lines.join("\n");
    expect(okLog).toContain("storage_unavailable");
    expect(okLog).toContain('"code":"ENOSPC"');
    expect(okLog).not.toContain("disk full");
  });

  it("safeError keeps only the name and a short code", () => {
    expect(safeError(Object.assign(new Error("password=x"), { code: "28P01" }))).toEqual({
      name: "Error",
      code: "28P01",
    });
    expect(safeError(Object.assign(new Error("x"), { code: "not a code; with spaces" }))).toEqual({
      name: "Error",
    });
    expect(
      safeError(new ExportStorageError({ cause: Object.assign(new Error(), { code: "ENOSPC" }) })),
    ).toEqual({
      name: "ExportStorageError",
      code: "ENOSPC",
    });
    expect(safeError("string")).toEqual({ name: "unknown" });
  });

  it("failureCodeFor maps errors to safe codes", () => {
    expect(failureCodeFor(new ExportBuildError("too_large"))).toBe("too_large");
    expect(failureCodeFor(new ExportStorageError())).toBe("storage_unavailable");
    const aborted = new AbortController();
    aborted.abort();
    expect(failureCodeFor(new Error("x"), aborted.signal)).toBe("timeout");
    expect(failureCodeFor(Object.assign(new Error(), { code: "57P01" }))).toBe(
      "database_unavailable",
    );
    expect(failureCodeFor(new Error("Connection terminated unexpectedly"))).toBe(
      "database_unavailable",
    );
    expect(failureCodeFor(Object.assign(new Error(), { code: "42501" }))).toBe("permission_lost");
    expect(failureCodeFor(new TypeError("x"))).toBe("internal");
  });
});

// ====================================================================== model
describe("export limits", () => {
  it("exportMode: small CSVs during the request, larger ones in the background, too many refused", () => {
    expect(exportMode("csv", 0)).toEqual({ mode: "sync" });
    expect(exportMode("csv", 2000)).toEqual({ mode: "sync" });
    expect(exportMode("csv", 2001)).toEqual({ mode: "background" });
    expect(exportMode("pdf", 10)).toEqual({ mode: "background" });
    expect(exportMode("csv", 100_000)).toEqual({ mode: "background" });
    expect(exportMode("csv", 100_001)).toEqual({ mode: "refused", code: "too_many_rows" });
    expect(() => exportMode("csv", -1)).toThrow(RangeError);
    expect(() => exportMode("csv", 1.5)).toThrow(RangeError);
  });

  it("checkBuiltFile enforces rows and the format's size", () => {
    expect(checkBuiltFile({ format: "csv" }, csv())).toBeNull();
    expect(
      checkBuiltFile({ format: "pdf" }, { ...csv(), bytes: new Uint8Array(10 * 1024 * 1024 + 1) }),
    ).toBe("too_large");
    expect(checkBuiltFile({ format: "csv" }, { ...csv(), rowCount: -1 })).toBe("internal");
  });
});

// ====================================================================== Lambda
describe("Lambda handler (local invocation with injected dependencies)", () => {
  function fakePool(store: ExportJobStore) {
    // The pg store is exercised against the real database elsewhere; here the pool is a fake
    // that answers the five function calls from the in-memory store.
    const pending: { job?: ClaimedExport } = {};
    const query = async (text: string, params: unknown[] = []) => {
      if (text.includes("claim_report_export")) {
        const j = await store.claim(params[0] as never, (params[1] as string | null) ?? undefined);
        return {
          rows: j
            ? [
                {
                  export_id: j.exportId,
                  claim_token: j.claimToken,
                  attempt: j.attempt,
                  organization_id: j.organizationId,
                  requested_by_user_id: j.requestedByUserId,
                  requester_role: j.requesterRole,
                  scope: j.scope,
                  report_type: j.reportType,
                  format: j.format,
                  enrollment_id: null,
                  parameters: j.parameters,
                  created_at: j.createdAt,
                },
              ]
            : [],
        };
      }
      if (text.includes("expire_report_exports")) {
        return {
          rows: (await store.expire(params[0] as number)).map((r) => ({
            export_id: r.exportId,
            organization_id: r.organizationId,
            storage_key: r.storageKey,
          })),
        };
      }
      if (text.includes("confirm_export_deleted")) {
        return {
          rows: [{ ok: await store.confirmDeleted(params[0] as string, params[1] as string) }],
        };
      }
      if (text.includes("fail_report_export")) {
        const r = await store.fail(
          { exportId: params[0], claimToken: params[1] } as ClaimedExport,
          params[2] as never,
        );
        return {
          rows: r
            ? [
                {
                  status: r.status,
                  next_attempt_at: r.status === "queued" ? r.nextAttemptAt : null,
                },
              ]
            : [],
        };
      }
      if (text.includes("complete_report_export")) {
        pending.job = { exportId: params[0], claimToken: params[1] } as ClaimedExport;
        const key = `${ORG}/${randomUUID()}`;
        return { rows: [{ status: "ready", storage_key: key }] };
      }
      return { rows: [] };
    };
    const calls: string[] = [];
    return {
      calls,
      query: query as never,
      connect: (async () => ({
        query: async (text: string, params?: unknown[]) => {
          calls.push(text.split(" ")[0]);
          return query(text, params);
        },
        release: () => {},
      })) as never,
    };
  }

  it("with no builders registered (Stage 12.6): nothing is claimed, the pool is not even opened", async () => {
    const getPool = vi.fn();
    const log = capture();
    const handler = createHandler({ getPool, getStorage: memoryStorage, builders: {}, log });
    expect(await handler({}, { getRemainingTimeInMillis: () => 900_000 })).toEqual({
      stoppedBecause: "no-builders",
      claimed: 0,
    });
    expect(getPool).not.toHaveBeenCalled();
  });

  it("missing configuration: a clear result without claiming; no URL in the log", async () => {
    const log = capture();
    const handler = createHandler({
      getPool: () => {
        throw new Error("DATABASE_URL postgres://user:pw@host/db is not set");
      },
      getStorage: memoryStorage,
      builders: { learners: async () => csv() },
      log,
    });
    expect(await handler({})).toEqual({ stoppedBecause: "not-configured", claimed: 0 });
    expect(log.lines.join("\n")).not.toMatch(/postgres:|pw@/);
  });

  it("processes jobs through the pg store, bounded by the Lambda's remaining time", async () => {
    const clock = { t: Date.now() };
    const { store, add, jobs } = fakeStore(clock);
    const pool = fakePool(store);
    const storage = memoryStorage();
    add();
    add();
    const handler = createHandler({
      getPool: () => pool,
      getStorage: () => storage,
      builders: { learners: async () => csv() },
      log: capture(),
    });
    const result = await handler({}, { getRemainingTimeInMillis: () => 900_000 });
    expect(result).toMatchObject({ stoppedBecause: "idle", claimed: 2, ready: 2 });
    expect(storage.files.size).toBe(2);
    expect(pool.calls.filter((c) => c === "BEGIN")).toHaveLength(2);
    expect(pool.calls.filter((c) => c === "COMMIT")).toHaveLength(2);
    void jobs;

    add();
    expect(await handler({}, { getRemainingTimeInMillis: () => 60_000 })).toMatchObject({
      stoppedBecause: "time",
      claimed: 0,
    });
  });

  it("an event with an export id processes only that export", async () => {
    const clock = { t: Date.now() };
    const { store, add, jobs } = fakeStore(clock);
    add();
    const target = add();
    const handler = createHandler({
      getPool: () => fakePool(store),
      getStorage: memoryStorage,
      builders: { learners: async () => csv() },
      log: capture(),
    });
    expect(await handler({ exportId: target.toUpperCase() })).toMatchObject({ claimed: 1 });
    expect(jobs.get(target)!.status).toBe("running"); // fake pool's complete does not touch the map
    expect([...jobs.values()].filter((j) => j.status === "queued")).toHaveLength(1);
  });

  it("exportIdFromEvent reads only a valid UUID", () => {
    const id = randomUUID();
    expect(exportIdFromEvent({ exportId: id })).toBe(id);
    expect(exportIdFromEvent({ exportId: "x'; drop" })).toBeUndefined();
    expect(exportIdFromEvent(null)).toBeUndefined();
    expect(exportIdFromEvent("str")).toBeUndefined();
  });

  it("the clean-up handler expires and deletes through the pg store", async () => {
    const clock = { t: Date.now() };
    const { store, add, jobs } = fakeStore(clock);
    const storage = memoryStorage();
    const id = add();
    const key = `${ORG}/${randomUUID()}old`;
    Object.assign(jobs.get(id)!, { status: "ready", key });
    storage.files.set(key, new Uint8Array(1));
    const cleanup = createCleanupHandler({
      getPool: () => fakePool(store),
      getStorage: () => storage,
      log: capture(),
    });
    expect(await cleanup()).toMatchObject({ deleted: 1, stoppedBecause: "done" });
    expect(storage.files.size).toBe(0);
    const broken = createCleanupHandler({
      getPool: () => fakePool(store),
      getStorage: () => {
        throw new Error("not configured");
      },
      log: capture(),
    });
    expect(await broken()).toEqual({ stoppedBecause: "not-configured" });
  });

  it("the pool settings: one connection, timeouts, its own application name", () => {
    expect(lambdaPoolConfig("postgres://x")).toMatchObject({
      max: 1,
      application_name: "credentialtrack-export-worker",
      statement_timeout: 60_000,
    });
  });

  it("the default (deployed) handler: without its AWS configuration it claims nothing", async () => {
    vi.stubEnv("FILE_STORAGE_S3_BUCKET", "");
    vi.stubEnv("DB_SECRET_ARN", "");
    const mod = await import("@/lambda/report-export-worker");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((l: string) => {
      lines.push(l);
    });
    try {
      expect(await mod.handler({})).toEqual({ stoppedBecause: "not-configured", claimed: 0 });
      expect(await mod.cleanupHandler()).toEqual({ stoppedBecause: "not-configured" });
      expect(() => mod.defaultStorage()).toThrow("not configured");
      // The configuration error names the variable, never a value.
      expect(lines.join("\n")).toContain("FILE_STORAGE_S3_BUCKET");
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("a failing prepare step (e.g. the secret cannot be read) claims nothing", async () => {
    const { store, add } = fakeStore({ t: Date.now() });
    add();
    let pools = 0;
    const handler = createHandler({
      getPool: () => {
        pools++;
        return fakePool(store);
      },
      getStorage: memoryStorage,
      builders: { learners: async () => ({ bytes: new Uint8Array(1), rowCount: 1 }) } as never,
      log: capture(),
      prepare: async () => {
        throw new Error("AccessDeniedException");
      },
    });
    expect(await handler({})).toEqual({ stoppedBecause: "not-configured", claimed: 0 });
    expect(pools).toBe(0);
  });
});
