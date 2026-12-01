import type { CohortSummary } from "@/server/training/progress-calc";

/**
 * Browser side of live cohort progress (Stage 8.10). No React here, so it can be tested without
 * a browser; the panel (live-progress-panel.tsx) is a thin wrapper.
 *
 * It listens to OUR same-origin SSE endpoint (Stage 8.9) with the normal session cookie. The
 * browser never sees a Convex token, secret or client - the server holds those.
 *
 *   event: snapshot  -> accepted only for this cohort, only with a HIGHER revision than any
 *                       shown before (also across reconnects), and only the approved summary
 *                       fields are kept
 *   event: status    -> "live" / "paused"
 *   event: end       -> "max-lifetime": the browser reconnects by itself (new permission check);
 *                       session / access problems: stop for good; outages: stop, offer "Try again"
 *   ": ping" lines   -> heartbeats; EventSource ignores comment lines, so they never show up
 *
 * Display only: progress numbers, never eligibility or credential decisions. If live updates
 * fail, the page's PostgreSQL numbers stay on screen.
 */

/** The summary fields the panel shows (all from the approved anonymous snapshot fields). */
export type LiveSummary = Pick<
  CohortSummary,
  | "activeLearners"
  | "completedLearners"
  | "withdrawnLearners"
  | "requirementsConfigured"
  | "averagePercent"
  | "allRequirementsMet"
  | "approvedMinutes"
  | "pendingMinutes"
>;

export interface LiveSnapshot {
  revision: number;
  computedAt: string;
  summary: LiveSummary;
}

export type EndKind = "signed-out" | "no-access" | "unavailable";

export type LiveState =
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "reconnecting" }
  | { kind: "paused" }
  | { kind: "ended"; end: EndKind };

export interface LiveView {
  state: LiveState;
  /** The newest live snapshot, or null (then the page's PostgreSQL numbers are shown). */
  snapshot: LiveSnapshot | null;
}

/** The parts of the browser's EventSource that are used (tests pass a fake). */
export interface EventSourceLike {
  readonly readyState: number; // 0 connecting, 1 open, 2 closed
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
}

const CLOSED = 2;
/** Connection attempts in a row that never reach "live" before the panel gives up. */
export const MAX_FAILED_ATTEMPTS = 5;

/** Copies only the approved summary fields (also used for the page's PostgreSQL numbers). */
export function pickSummary(s: LiveSummary): LiveSummary {
  return {
    activeLearners: s.activeLearners,
    completedLearners: s.completedLearners,
    withdrawnLearners: s.withdrawnLearners,
    requirementsConfigured: s.requirementsConfigured,
    averagePercent: s.averagePercent,
    allRequirementsMet: s.allRequirementsMet,
    approvedMinutes: s.approvedMinutes,
    pendingMinutes: s.pendingMinutes,
  };
}

const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const countOrNull = (v: unknown) => v === null || count(v);

/** Validates one `snapshot` event. Anything unexpected -> null (ignored). */
export function parseSnapshot(data: string, cohortId: string): LiveSnapshot | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const s = r.summary as Record<string, unknown> | null | undefined;
  if (
    r.cohortId !== cohortId ||
    !count(r.revision) ||
    typeof r.computedAt !== "string" ||
    !s ||
    typeof s !== "object" ||
    !count(s.activeLearners) ||
    !count(s.completedLearners) ||
    !count(s.withdrawnLearners) ||
    typeof s.requirementsConfigured !== "boolean" ||
    !countOrNull(s.averagePercent) ||
    !countOrNull(s.allRequirementsMet) ||
    !count(s.approvedMinutes) ||
    !count(s.pendingMinutes)
  ) {
    return null;
  }
  return {
    revision: r.revision as number,
    computedAt: r.computedAt,
    summary: pickSummary(s as unknown as LiveSummary),
  };
}

function endKind(reason: unknown): EndKind | "reconnect" | "transient" {
  switch (reason) {
    case "max-lifetime":
      return "reconnect";
    case "live-unavailable":
      return "transient";
    case "session-expired":
    case "session-revoked":
      return "signed-out";
    case "access-revoked":
      return "no-access";
    default:
      // "revalidation-unavailable" and anything unknown: fail closed, offer "Try again".
      return "unavailable";
  }
}

export interface LiveProgressController {
  /** After an "unavailable" end: open a fresh connection. */
  retry(): void;
  /** Stops for good (component unmount / leaving the page). Idempotent. */
  close(): void;
}

export function startLiveProgress(options: {
  url: string;
  cohortId: string;
  onChange: (view: LiveView) => void;
  createEventSource?: (url: string) => EventSourceLike;
  maxFailedAttempts?: number;
}): LiveProgressController {
  const create = options.createEventSource ?? ((url: string) => new EventSource(url));
  const maxFailed = options.maxFailedAttempts ?? MAX_FAILED_ATTEMPTS;
  let view: LiveView = { state: { kind: "connecting" }, snapshot: null };
  let source: EventSourceLike | null = null;
  let stopped = false; // closed by the page
  let failed = 0;
  /** The server announced its close with an `end` event: its connection error is expected. */
  let expectClose = false;

  const update = (next: Partial<LiveView>) => {
    if (stopped) return;
    view = { ...view, ...next };
    options.onChange(view);
  };

  const disconnect = () => {
    const s = source;
    source = null;
    if (s) {
      s.onopen = null;
      s.onerror = null;
      s.close();
    }
  };

  const endFor = (end: EndKind) => {
    disconnect();
    update({ state: { kind: "ended", end } });
  };

  function connect() {
    disconnect();
    const s = create(options.url);
    source = s;
    expectClose = false;
    // Events from an EventSource we already replaced or closed are ignored.
    const current = () => source === s && !stopped;

    s.addEventListener("snapshot", (e) => {
      if (!current()) return;
      const snapshot = parseSnapshot(String(e.data), options.cohortId);
      if (!snapshot) return;
      if (view.snapshot && snapshot.revision <= view.snapshot.revision) return; // stale
      failed = 0;
      update({
        snapshot,
        state: view.state.kind === "paused" ? view.state : { kind: "live" },
      });
    });
    s.addEventListener("status", (e) => {
      if (!current()) return;
      let state: unknown;
      try {
        state = (JSON.parse(String(e.data)) as { state?: unknown }).state;
      } catch {
        return;
      }
      if (state === "live") {
        failed = 0;
        update({ state: { kind: "live" } });
      } else if (state === "paused") {
        update({ state: { kind: "paused" } });
      }
    });
    s.addEventListener("end", (e) => {
      if (!current()) return;
      let reason: unknown;
      try {
        reason = (JSON.parse(String(e.data)) as { reason?: unknown }).reason;
      } catch {
        reason = undefined;
      }
      const kind = endKind(reason);
      expectClose = true;
      if (kind === "reconnect") {
        // The server closes now; EventSource reconnects after the server's retry delay (5 s).
        update({ state: { kind: "reconnecting" } });
      } else if (kind === "transient") {
        failed++;
        if (failed >= maxFailed) endFor("unavailable");
        else update({ state: { kind: "reconnecting" } });
      } else {
        endFor(kind);
      }
    });
    s.onerror = () => {
      if (!current()) return;
      if (s.readyState === CLOSED) {
        // The browser gave up: e.g. 401/403/404/429/503 (not an event stream).
        endFor("unavailable");
        return;
      }
      // Dropped connection: EventSource retries by itself.
      if (expectClose) {
        expectClose = false; // announced by an end event, already handled
        return;
      }
      failed++;
      if (failed >= maxFailed) endFor("unavailable");
      else update({ state: { kind: "reconnecting" } });
    };
  }

  connect();

  return {
    retry() {
      if (stopped || view.state.kind !== "ended" || view.state.end !== "unavailable") return;
      failed = 0;
      update({ state: { kind: "connecting" } });
      connect();
    },
    close() {
      if (stopped) return;
      disconnect();
      stopped = true;
    },
  };
}
