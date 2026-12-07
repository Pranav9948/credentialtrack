import "server-only";
import { after } from "next/server";
import { createPgExportStore } from "@/lib/report-exports/pg-store";
import {
  runExportCleanup,
  runExportWorker,
  type CleanupSummary,
  type ExportBuilders,
  type RunSummary,
  type WorkerDeps,
} from "@/lib/report-exports/worker";
import { getDb } from "@/server/db/client";
import { logger } from "@/server/log/logger";
import { getFileStorage } from "@/server/storage/config";
import { EXPORT_BUILDERS } from "./builders";
import { auditEvidencePackReady } from "./evidence-pack";
import { exportFileStorage } from "./storage";

/**
 * The LOCAL export worker inside the web process (design §11, §13, §27): after a response is
 * sent (Next.js `after()`), process due export jobs with the shared worker core, and - at most
 * once every 10 minutes per process - run the retention clean-up. The database is the queue, so
 * a restart loses nothing: an interrupted job is taken over after its lease.
 *
 * Nothing happens while file storage is off. Builders: ./builders.ts (CSV since Stage 12.5).
 */

const log = logger.child({ component: "export-worker" });
const CLEANUP_EVERY_MS = 10 * 60_000;
let lastCleanup = 0;
let running = false;

/**
 * The worker's dependencies in the web process: the app's database pool, the existing file
 * storage and the builder registry. null while file storage is off (nothing can be stored).
 */
export function exportWorkerDeps(builders: ExportBuilders = EXPORT_BUILDERS): WorkerDeps | null {
  const files = getFileStorage();
  if (!files) return null;
  return {
    store: createPgExportStore(getDb().$client),
    storage: exportFileStorage(files),
    builders,
    log,
    // Stage 12.8: report.evidence_pack_generated after an evidence pack is ready.
    onReady: auditEvidencePackReady,
  };
}

export interface LocalRunResult {
  worker: RunSummary | null;
  cleanup: CleanupSummary | null;
}

/** One bounded pass (exported for tests and the `exports:worker` process). Never throws. */
export async function runExportWorkOnce(
  options: {
    exportId?: string;
    builders?: ExportBuilders;
    forceCleanup?: boolean;
    now?: () => number;
  } = {},
): Promise<LocalRunResult> {
  const result: LocalRunResult = { worker: null, cleanup: null };
  const deps = exportWorkerDeps(options.builders);
  if (!deps) return result;
  try {
    if (Object.keys(deps.builders).length > 0) {
      result.worker = await runExportWorker(deps, { maxJobs: 5, exportId: options.exportId });
    }
    const now = (options.now ?? Date.now)();
    if (options.forceCleanup || now - lastCleanup >= CLEANUP_EVERY_MS) {
      lastCleanup = now;
      result.cleanup = await runExportCleanup(deps);
    }
  } catch {
    // runExportWorker / runExportCleanup do not throw; this only guards unexpected bugs.
  }
  return result;
}

/**
 * Schedule a pass after the current response (an export request in 12.5, or opening the
 * exports page: the "sweep on the next request"). Returns immediately; never throws. Passes do
 * not overlap within a process (the database prevents double processing across processes).
 */
export function scheduleExportWork(options: { exportId?: string } = {}): void {
  const runSafely = async () => {
    if (running) return;
    running = true;
    try {
      await runExportWorkOnce(options);
    } finally {
      running = false;
    }
  };
  try {
    after(runSafely);
  } catch {
    // Outside a request (scripts, tests): run in the background instead.
    void runSafely().catch(() => undefined);
  }
}

/** Tests: forget when the clean-up last ran. */
export function resetExportWorkerForTests(): void {
  lastCleanup = 0;
  running = false;
}
