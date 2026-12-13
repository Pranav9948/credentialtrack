import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgExportStore } from "@/lib/report-exports/pg-store";
import {
  runExportCleanup,
  runExportWorker,
  type BuiltFile,
  type ClaimedExport,
  type ExportBuilders,
  type Logger,
  type WorkerDeps,
} from "@/lib/report-exports/worker";
import { exportFileStorage } from "@/server/exports/storage";
import { TEST_DB, acquireExportJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 12.6: the shared worker core end to end - the REAL trusted functions (pg store, app
 * role), the EXISTING local file storage in a temporary folder, and a test builder (the real
 * builders arrive with 12.5 / 12.7 / 12.8). Covers success, retry, crash recovery, a stale
 * worker, the storage write rolled back, and retention clean-up deleting real files.
 */
describe.skipIf(!hasTestDatabase)("report export worker - real database and local storage", () => {
  let admin: pg.Client;
  let app: pg.Pool;
  let releaseLock: () => Promise<void>;
  let dir: string;
  let files: ReturnType<typeof exportFileStorage>;
  let root: string;

  const run = randomUUID().slice(0, 6);
  const org = { id: randomUUID(), slug: `t126w-${run}` };
  const coord = randomUUID();
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };
  const CONTENT = new TextEncoder().encode("Learner,Hours\nA,10\n");
  const built = (): BuiltFile => ({
    bytes: CONTENT,
    rowCount: 1,
    contentType: "text/csv; charset=utf-8",
  });
  let nonce = 0;

  async function replica(sql: string, params: unknown[]) {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      await q(sql, params);
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }
  async function requestExport(): Promise<string> {
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [coord, org.id],
      );
      const { rows } = await c.query(
        "SELECT export_id FROM app.request_report_export($1, 'organization', 'learners', 'csv', $2::jsonb)",
        [org.id, JSON.stringify({ page: ++nonce })],
      );
      await c.query("COMMIT");
      return rows[0].export_id;
    } finally {
      c.release();
    }
  }
  const row = async (id: string) =>
    (await q("SELECT * FROM report_exports WHERE id = $1", [id])).rows[0];
  const fileOf = (key: string) => path.join(root, "exports", ...key.split("/"));
  const deps = (builders: ExportBuilders, storage = files): WorkerDeps => ({
    store: createPgExportStore(app),
    storage,
    builders,
    log: silent,
  });
  async function settle() {
    await replica(
      `UPDATE report_exports SET status = 'failed', failure_code = 'internal', completed_at = now(),
              claim_token = NULL, next_attempt_at = NULL
        WHERE organization_id = $1 AND status IN ('queued', 'running')`,
      [org.id],
    );
  }

  beforeAll(async () => {
    releaseLock = await acquireExportJobLock();
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    app = new pg.Pool({ connectionString: TEST_DB.app, max: 4 });
    // Only export test files create exports; clear what an interrupted run left behind so the
    // worker below never picks up another file's jobs.
    await q("DELETE FROM report_exports");
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,'T126W coord')", [
      coord,
      `t126w-${run}-coord`,
      `t126w-${run}-coord@example.com`,
    ]);
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T126W',$3)",
      [org.id, org.slug, coord],
    );
    await q(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'coordinator')",
      [org.id, coord],
    );

    const { LocalFileStorage } = await import("@/server/storage/local");
    dir = await mkdtemp(path.join(tmpdir(), "ct-exports-"));
    root = path.join(dir, "files-root");
    files = exportFileStorage(
      new LocalFileStorage({ rootDir: "files-root", secret: "e".repeat(40), cwd: dir }),
    );
  }, 60_000);

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = $1", [org.id]);
    await q("DELETE FROM users WHERE id = $1", [coord]);
    await admin.end();
    await app.end();
    await rm(dir, { recursive: true, force: true });
    await releaseLock();
  });

  it("a queued export is built as the requester, written to storage and recorded ready", async () => {
    const id = await requestExport();
    let seen: ClaimedExport | undefined;
    const summary = await runExportWorker(
      deps({
        learners: async (job) => {
          seen = job;
          return built();
        },
      }),
    );
    expect(summary).toMatchObject({ stoppedBecause: "idle", claimed: 1, ready: 1 });
    expect(seen).toMatchObject({
      exportId: id,
      requestedByUserId: coord,
      requesterRole: "coordinator",
      organizationId: org.id,
    });
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", row_count: 1, size_bytes: CONTENT.length });
    expect(r.sha256).toBe(createHash("sha256").update(CONTENT).digest("hex"));
    expect(r.storage_key.startsWith(`${org.id}/`)).toBe(true);
    expect(new Uint8Array(await readFile(fileOf(r.storage_key)))).toEqual(CONTENT);
  });

  it("a worker without builders claims nothing; the registry has the four report types (12.5) and evidence packs (12.8)", async () => {
    const id = await requestExport();
    expect(await runExportWorker(deps({}))).toMatchObject({ stoppedBecause: "idle", claimed: 0 });
    expect((await row(id)).status).toBe("queued");
    const { EXPORT_BUILDERS } = await import("@/server/exports/builders");
    expect(Object.keys(EXPORT_BUILDERS).sort()).toEqual([
      "certificates",
      "cohorts",
      "completion",
      "evidence_pack",
      "learners",
    ]);
    await settle();
  });

  it("Stage 12.12: the database refuses a training-hours export request (0043), nothing stored", async () => {
    for (const type of ["hours_summary", "hours_entries"]) {
      const c = await app.connect();
      try {
        await c.query("BEGIN");
        await c.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [coord, org.id],
        );
        await expect(
          c.query(
            "SELECT export_id FROM app.request_report_export($1, 'organization', $2, 'csv', '{}'::jsonb)",
            [org.id, type],
          ),
          type,
        ).rejects.toMatchObject({
          code: "23514",
          message: "Training hours reports are no longer available",
        });
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
    }
    expect(
      (
        await q(
          "SELECT count(*)::int AS n FROM report_exports WHERE organization_id = $1 AND report_type::text LIKE 'hours_%'",
          [org.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it("storage failure: nothing recorded, no file left, retried after 1 minute, then ready", async () => {
    const id = await requestExport();
    let key: string | undefined;
    const failing = {
      put: async (k: string, bytes: Uint8Array, type: string) => {
        key = k;
        await files.put(k, bytes, type); // the file is written, then the "connection" breaks
        throw new Error("network");
      },
      delete: files.delete,
    };
    expect(await runExportWorker(deps({ learners: async () => built() }, failing))).toMatchObject({
      retried: 1,
    });
    const r = await row(id);
    expect(r).toMatchObject({
      status: "queued",
      attempts: 1,
      storage_key: null,
      failure_code: null,
    });
    expect(existsSync(fileOf(key!))).toBe(false); // the partial file was removed
    await replica("UPDATE report_exports SET next_attempt_at = now() WHERE id = $1", [id]);
    expect(await runExportWorker(deps({ learners: async () => built() }))).toMatchObject({
      ready: 1,
    });
    expect(await row(id)).toMatchObject({ status: "ready", attempts: 2 });
  });

  it("crash recovery: a job abandoned mid-build is taken over after the lease", async () => {
    const id = await requestExport();
    const crashed = await createPgExportStore(app).claim(["learners"], id);
    expect(crashed?.attempt).toBe(1);
    expect(await runExportWorker(deps({ learners: async () => built() }))).toMatchObject({
      claimed: 0,
    });
    await replica(
      "UPDATE report_exports SET claimed_at = now() - interval '11 minutes' WHERE id = $1",
      [id],
    );
    expect(await runExportWorker(deps({ learners: async () => built() }))).toMatchObject({
      ready: 1,
    });
    expect(await row(id)).toMatchObject({ status: "ready", attempts: 2 });
    // The crashed worker comes back late: its result is refused and writes nothing.
    let wrote = false;
    const late = await createPgExportStore(app).complete(
      crashed!,
      { rowCount: 1, sizeBytes: 1, sha256: "b".repeat(64) },
      async () => {
        wrote = true;
      },
    );
    expect(late).toBe("lost");
    expect(wrote).toBe(false);
  });

  it("a builder error fails the export with a safe code (no message stored)", async () => {
    const id = await requestExport();
    await runExportWorker(
      deps({ learners: async () => Promise.reject(new Error("secret details")) }),
    );
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed", failure_code: "internal", storage_key: null });
    expect(JSON.stringify(r)).not.toContain("secret details");
  });

  it("retention: expired files are deleted from storage and the deletion recorded; history kept", async () => {
    const id = await requestExport();
    await runExportWorker(deps({ learners: async () => built() }));
    const r = await row(id);
    expect(existsSync(fileOf(r.storage_key))).toBe(true);
    await replica(
      `UPDATE report_exports SET started_at = started_at - interval '8 days', completed_at = completed_at - interval '8 days',
              expires_at = expires_at - interval '8 days' WHERE organization_id = $1 AND status = 'ready'`,
      [org.id],
    );
    const summary = await runExportCleanup(deps({}));
    expect(summary).toMatchObject({ stoppedBecause: "done", deleteFailures: 0 });
    expect(summary.deleted).toBeGreaterThanOrEqual(1);
    expect(existsSync(fileOf(r.storage_key))).toBe(false);
    const after = await row(id);
    expect(after).toMatchObject({ status: "expired", storage_key: r.storage_key, row_count: 1 });
    expect(after.file_deleted_at).not.toBeNull();
    // Idempotent: nothing left to do.
    expect(await runExportCleanup(deps({}))).toMatchObject({
      deleted: 0,
      deleteFailures: 0,
      stoppedBecause: "done",
    });
  });

  it("a deletion that fails is retried by the next clean-up", async () => {
    const id = await requestExport();
    await runExportWorker(deps({ learners: async () => built() }));
    const r = await row(id);
    await replica(
      `UPDATE report_exports SET started_at = started_at - interval '8 days', completed_at = completed_at - interval '8 days',
              expires_at = expires_at - interval '8 days' WHERE id = $1`,
      [id],
    );
    const broken = { put: files.put, delete: async () => Promise.reject(new Error("down")) };
    expect(await runExportCleanup(deps({}, broken))).toMatchObject({
      deleted: 0,
      deleteFailures: 1,
    });
    expect((await row(id)).file_deleted_at).toBeNull();
    expect(existsSync(fileOf(r.storage_key))).toBe(true);
    expect(await runExportCleanup(deps({}))).toMatchObject({ deleted: 1 });
    expect(existsSync(fileOf(r.storage_key))).toBe(false);
  });
});
