import "server-only";
import { sql } from "drizzle-orm";
import { after } from "next/server";
import { withDbContext } from "@/server/db/context";
import { logger } from "@/server/log/logger";
import { dbContext, type OrgActor } from "@/server/training/common";
import { buildCohortSnapshot, cohortProgressInputsSchema } from "./snapshot";
import { getSnapshotTransport } from "./transport";

/**
 * Progress refresh publisher (Stage 8.7). Runs AFTER the business transaction has committed:
 *   1. asks PostgreSQL which cohorts have revision > published_revision (catch-up: also covers
 *      changes made by the database itself and earlier failed publishes);
 *   2. reads each cohort's anonymous inputs + revision in ONE statement snapshot
 *      (app.cohort_progress_inputs - used ONLY here, never returned to a user);
 *   3. builds the snapshot with the existing calculator and sends it (time limit);
 *   4. on "stored" or "stale", records published_revision (it only ever increases).
 * Never throws and never blocks the request; failures are logged (ids only) and stay pending.
 */

export const PUBLISH_TIMEOUT_MS = 3_000;
const MAX_COHORTS_PER_RUN = 20;

export interface PublishReport {
  status: "not-configured" | "done";
  published: { cohortId: string; revision: number; result: "stored" | "stale" }[];
  failed: { cohortId: string; reason: "timeout" | "error" }[];
}

function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, ms);
    run(controller.signal).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Publishes every pending cohort the caller may publish. Never throws. */
export async function publishPendingProgress(
  actor: OrgActor,
  options: { timeoutMs?: number } = {},
): Promise<PublishReport> {
  const report: PublishReport = { status: "done", published: [], failed: [] };
  const transport = getSnapshotTransport();
  if (!transport) return { ...report, status: "not-configured" };
  const timeoutMs = options.timeoutMs ?? PUBLISH_TIMEOUT_MS;

  try {
    const pending = await withDbContext(dbContext(actor), (tx) =>
      tx.execute<{ cohort_id: string }>(
        sql`SELECT cohort_id FROM app.pending_progress_cohorts(${actor.org.id}::uuid, ${MAX_COHORTS_PER_RUN})`,
      ),
    );
    for (const { cohort_id: cohortId } of pending.rows) {
      try {
        const raw = await withDbContext(
          dbContext(actor),
          (tx) =>
            tx.execute<{ inputs: unknown }>(
              sql`SELECT app.cohort_progress_inputs(${actor.org.id}::uuid, ${cohortId}::uuid) AS inputs`,
            ),
          { isolationLevel: "repeatable read", accessMode: "read only" },
        );
        const inputs = raw.rows[0]?.inputs;
        if (!inputs) continue; // not allowed / gone: stays pending for someone who may
        const snapshot = buildCohortSnapshot(
          actor.org.id,
          cohortId,
          cohortProgressInputsSchema.parse(inputs),
        );
        const result = await withTimeout(
          (signal) => transport.publish(snapshot, signal),
          timeoutMs,
        );
        await withDbContext(dbContext(actor), (tx) =>
          tx.execute(
            sql`SELECT app.mark_progress_published(${actor.org.id}::uuid, ${cohortId}::uuid, ${snapshot.revision}::bigint)`,
          ),
        );
        report.published.push({ cohortId, revision: snapshot.revision, result });
      } catch (error) {
        const reason = error instanceof Error && error.message === "timeout" ? "timeout" : "error";
        report.failed.push({ cohortId, reason });
        // Ids and the error type only - never snapshot contents.
        logger.warn(
          {
            cohortId,
            orgId: actor.org.id,
            transport: transport.name,
            reason,
            err: error instanceof Error ? error.name : "unknown",
          },
          "Progress snapshot publish failed (will retry on the next change)",
        );
      }
    }
  } catch (error) {
    logger.warn(
      { orgId: actor.org.id, err: error instanceof Error ? error.name : "unknown" },
      "Progress publisher could not read pending cohorts",
    );
  }
  return report;
}

/**
 * For API route handlers: `return withProgressRefresh(actor, await service(...))`. The service's
 * transaction has committed when it returns; the refresh is then requested and the result passed
 * through unchanged. (A service error throws before this runs: no refresh for failed changes.)
 */
export function withProgressRefresh<T>(actor: OrgActor, result: T): T {
  requestProgressRefresh(actor);
  return result;
}

/**
 * Call after a successful progress-related change (or when a staff progress page opens).
 * Schedules publishPendingProgress to run after the response is sent; returns immediately and
 * never throws. Does nothing at all while no transport is configured.
 */
export function requestProgressRefresh(actor: OrgActor): void {
  if (!getSnapshotTransport()) return;
  const runSafely = () =>
    publishPendingProgress({ user: { id: actor.user.id }, org: { id: actor.org.id } }).catch(
      () => undefined,
    );
  try {
    after(runSafely);
  } catch {
    // Outside a request (scripts, tests): run in the background instead.
    void runSafely();
  }
}
