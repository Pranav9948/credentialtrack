import "server-only";
import { logger } from "@/server/log/logger";
import type { ProgressSnapshot } from "./snapshot";
import type { SnapshotSource } from "./snapshot-source";
import {
  TOKEN_LIFETIME_MS,
  createViewerToken,
  type TokenRegistry,
  type ViewerToken,
} from "./viewer-tokens";

/**
 * One live-progress stream (Stage 8.9, Option B): server-sent events for ONE organization and
 * cohort, opened only after the route's permission checks.
 *
 *   - creates a viewer token, registers only its hash (15 min), subscribes to that one cohort;
 *     the token never leaves this closure (never sent to the browser, never logged)
 *   - forwards only snapshots for this org/cohort with a HIGHER revision, rebuilt from the
 *     approved fields only
 *   - heartbeat every 15 s; re-check every 60 s (session expiry, Cognito, permission) and ends
 *     on any non-"ok" result; ends after 10 min; "paused" after 10 s without Convex
 *   - ONE idempotent cleanup on every ending (browser disconnect, cancel, end, error): stops
 *     timers, unsubscribes, revokes the token, frees the stream slot
 */

export const STREAM_TIMINGS = {
  heartbeatMs: 15_000,
  recheckMs: 60_000,
  maxLifetimeMs: 10 * 60_000,
  retryMs: 5_000,
  pausedAfterMs: 10_000,
  connectionCheckMs: 2_000,
};
export type StreamTimings = typeof STREAM_TIMINGS;

export type RecheckResult =
  "ok" | "session-expired" | "session-revoked" | "revalidation-unavailable" | "access-revoked";
export type EndReason = Exclude<RecheckResult, "ok"> | "max-lifetime" | "live-unavailable";

export interface CohortStreamDeps {
  source: SnapshotSource;
  tokens: TokenRegistry;
  /** The 60-second re-check (the route builds it from the session and the database). */
  recheck: () => Promise<RecheckResult>;
  createToken?: () => Promise<ViewerToken>;
  timings?: Partial<StreamTimings>;
  /** Called exactly once when the stream is cleaned up (frees the stream slot). */
  onClosed?: () => void;
}

/** Only the approved snapshot fields leave the server (defense in depth). */
function approvedFields(s: ProgressSnapshot): ProgressSnapshot {
  return {
    orgId: s.orgId,
    cohortId: s.cohortId,
    revision: s.revision,
    computedAt: s.computedAt,
    summary: {
      activeLearners: s.summary.activeLearners,
      completedLearners: s.summary.completedLearners,
      withdrawnLearners: s.summary.withdrawnLearners,
      requirementsConfigured: s.summary.requirementsConfigured,
      averagePercent: s.summary.averagePercent,
      allRequirementsMet: s.summary.allRequirementsMet,
      approvedMinutes: s.summary.approvedMinutes,
      pendingMinutes: s.summary.pendingMinutes,
    },
    learners: s.learners.map((l) => ({
      enrollmentId: l.enrollmentId,
      status: l.status,
      percent: l.percent,
      complete: l.complete,
      metCount: l.metCount,
      totalCount: l.totalCount,
      approvedMinutes: l.approvedMinutes,
      pendingMinutes: l.pendingMinutes,
    })),
  };
}

export function createCohortStream(
  params: { orgId: string; cohortId: string; signal: AbortSignal },
  deps: CohortStreamDeps,
): ReadableStream<Uint8Array> {
  const timings = { ...STREAM_TIMINGS, ...deps.timings };
  const encoder = new TextEncoder();
  const log = logger.child({
    orgId: params.orgId,
    cohortId: params.cohortId,
    component: "progress-stream",
  });

  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cleanedUp = false;
  let tokenHash: string | null = null;
  let unsubscribe: (() => void) | null = null;
  let lastRevision = -1;
  let errored = false;
  let disconnectedSince: number | null = null;
  let paused = false;
  let rechecking = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const intervals: ReturnType<typeof setInterval>[] = [];

  const onAbort = () => cleanup();

  function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const t of timers) clearTimeout(t);
    for (const i of intervals) clearInterval(i);
    params.signal.removeEventListener("abort", onAbort);
    try {
      unsubscribe?.();
    } catch {
      /* best effort */
    }
    unsubscribe = null;
    if (tokenHash) {
      const hash = tokenHash;
      tokenHash = null;
      deps.tokens
        .revoke(hash)
        .catch((error: unknown) =>
          log.warn(
            { err: error instanceof Error ? error.name : "unknown" },
            "Viewer token revoke failed (it expires on its own)",
          ),
        );
    }
    try {
      deps.onClosed?.();
    } catch {
      /* best effort */
    }
  }

  function send(text: string) {
    if (cleanedUp || !controller) return;
    try {
      controller.enqueue(encoder.encode(text));
    } catch {
      cleanup(); // the browser went away
    }
  }
  const event = (name: string, data: unknown) =>
    send(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);

  function end(reason: EndReason) {
    if (cleanedUp) return;
    event("end", { reason });
    try {
      controller?.close();
    } catch {
      /* already closed */
    }
    cleanup();
  }

  function setConnected(connected: boolean) {
    if (connected) {
      disconnectedSince = null;
      if (paused) {
        paused = false;
        event("status", { state: "live" });
      }
      return;
    }
    disconnectedSince ??= Date.now();
    if (!paused && Date.now() - disconnectedSince >= timings.pausedAfterMs) {
      paused = true;
      event("status", { state: "paused" });
    }
  }

  return new ReadableStream<Uint8Array>({
    start: async (c) => {
      controller = c;
      if (params.signal.aborted) return cleanup();
      params.signal.addEventListener("abort", onAbort, { once: true });
      send(`retry: ${timings.retryMs}\n\n`);

      try {
        const token = await (deps.createToken ?? createViewerToken)();
        await deps.tokens.issue(
          token.hash,
          params.orgId,
          params.cohortId,
          Date.now() + TOKEN_LIFETIME_MS,
        );
        tokenHash = token.hash;
        if (cleanedUp) {
          // Closed while registering: clean up the token we just created.
          tokenHash = null;
          await deps.tokens.revoke(token.hash).catch(() => undefined);
          return;
        }
        unsubscribe = deps.source.subscribe(
          { orgId: params.orgId, cohortId: params.cohortId, token: token.token },
          (snapshot) => {
            errored = false;
            if (!snapshot) return; // none yet / token not (yet) valid: keep waiting
            if (snapshot.orgId !== params.orgId || snapshot.cohortId !== params.cohortId) return;
            if (snapshot.revision <= lastRevision) return; // never go backwards
            lastRevision = snapshot.revision;
            event("snapshot", approvedFields(snapshot));
          },
          () => {
            errored = true;
          },
        );
      } catch (error) {
        log.warn(
          { err: error instanceof Error ? error.name : "unknown" },
          "Live progress could not start",
        );
        return end("live-unavailable");
      }

      event("status", { state: "live" });
      intervals.push(setInterval(() => send(": ping\n\n"), timings.heartbeatMs));
      intervals.push(
        setInterval(
          () => setConnected(deps.source.isConnected() && !errored),
          timings.connectionCheckMs,
        ),
      );
      intervals.push(
        setInterval(() => {
          if (rechecking || cleanedUp) return;
          rechecking = true;
          deps
            .recheck()
            .catch((): RecheckResult => "revalidation-unavailable")
            .then((result) => {
              rechecking = false;
              if (result !== "ok") end(result);
            });
        }, timings.recheckMs),
      );
      timers.push(setTimeout(() => end("max-lifetime"), timings.maxLifetimeMs));
    },
    cancel: () => cleanup(),
  });
}
