"use client";

import { useEffect, useRef, useState } from "react";
import {
  startLiveProgress,
  type LiveProgressController,
  type LiveState,
  type LiveSummary,
  type LiveView,
} from "./live-progress";

/**
 * Live cohort summary (Stage 8.10). Starts with the page's PostgreSQL numbers and replaces them
 * with newer live snapshots from our same-origin SSE endpoint. If live updates fail, the
 * PostgreSQL numbers simply stay. Progress only - no eligibility or credential decisions.
 */
export function LiveProgressPanel({
  streamUrl,
  cohortId,
  initial,
  asOf,
}: {
  streamUrl: string;
  cohortId: string;
  /** The page's PostgreSQL summary (approved fields only). */
  initial: LiveSummary;
  /** When the page loaded it (ISO). */
  asOf: string;
}) {
  const [view, setView] = useState<LiveView>({ state: { kind: "connecting" }, snapshot: null });
  const controller = useRef<LiveProgressController | null>(null);

  useEffect(() => {
    const c = startLiveProgress({ url: streamUrl, cohortId, onChange: setView });
    controller.current = c;
    // Unmount or leaving the page: close the EventSource.
    return () => {
      c.close();
      controller.current = null;
    };
  }, [streamUrl, cohortId]);

  const summary = view.snapshot?.summary ?? initial;
  const source = view.snapshot
    ? `Live data · updated ${utc(view.snapshot.computedAt)} UTC`
    : `Page data as of ${utc(asOf)} UTC`;

  const percent = summary.averagePercent;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-[var(--ui-text-muted)]">
        <StatusPill state={view.state} />
        <span>{source}</span>
        {view.state.kind === "ended" && view.state.end === "unavailable" && (
          <button
            type="button"
            onClick={() => controller.current?.retry()}
            className="ui-btn ui-btn-secondary min-h-7 px-2.5 text-xs"
          >
            Try again
          </button>
        )}
      </div>
      <EndedMessage state={view.state} />
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <Stat
          label="Average progress"
          hint="Active learners"
          value={percent === null ? "—" : `${percent}%`}
          wide
        >
          {percent !== null && (
            <div
              className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[var(--ui-surface-muted)] ring-1 ring-[var(--ui-border)] ring-inset"
              role="progressbar"
              aria-label="Average progress of active learners"
              aria-valuenow={percent}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className="h-full rounded-full bg-brand-600 dark:bg-brand-400"
                style={{ width: `${percent}%` }}
              />
            </div>
          )}
        </Stat>
        <Stat
          label="All requirements met"
          hint="Active learners"
          value={summary.allRequirementsMet === null ? "—" : summary.allRequirementsMet}
          tone={summary.allRequirementsMet === null ? undefined : "success"}
        />
        <Stat label="Active learners" value={summary.activeLearners} />
        <Stat label="Completed" value={summary.completedLearners} />
        <Stat label="Withdrawn" value={summary.withdrawnLearners} />
      </dl>
    </div>
  );
}

const utc = (iso: string) => iso.slice(0, 16).replace("T", " ");

const STATUS: Record<LiveState["kind"], { label: string; dot: string }> = {
  connecting: { label: "Connecting…", dot: "bg-slate-400" },
  live: { label: "Live", dot: "bg-emerald-500" },
  reconnecting: { label: "Reconnecting…", dot: "bg-amber-500" },
  paused: { label: "Paused - live updates temporarily unavailable", dot: "bg-amber-500" },
  ended: { label: "Live updates stopped", dot: "bg-slate-400" },
};

function StatusPill({ state }: { state: LiveState }) {
  const s = STATUS[state.kind];
  return (
    <span
      role="status"
      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--ui-surface-muted)] px-2.5 py-0.5 font-medium text-[var(--ui-text)] ring-1 ring-[var(--ui-border)]"
    >
      <span
        aria-hidden
        className={`inline-block size-2 rounded-full ${s.dot} ${state.kind === "live" ? "motion-safe:animate-pulse" : ""}`}
      />
      {s.label}
    </span>
  );
}

function EndedMessage({ state }: { state: LiveState }) {
  if (state.kind !== "ended") return null;
  const text =
    state.end === "signed-out"
      ? "Your session has ended. Reload the page to sign in again."
      : state.end === "no-access"
        ? "You no longer have access to this cohort's progress."
        : "Live updates are unavailable right now. The numbers below may be out of date; reload the page for the latest.";
  return (
    <p className="rounded-control border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
      {text}
    </p>
  );
}

function Stat({
  label,
  value,
  hint,
  tone,
  wide = false,
  children,
}: {
  label: string;
  value: string | number;
  hint?: string;
  tone?: "success" | "warning";
  wide?: boolean;
  children?: React.ReactNode;
}) {
  const accent =
    tone === "success"
      ? "text-emerald-700 dark:text-emerald-300"
      : tone === "warning"
        ? "text-amber-700 dark:text-amber-300"
        : "text-[var(--ui-text)]";
  return (
    <div className={`ui-card px-4 py-3 ${wide ? "col-span-2 sm:col-span-1 lg:col-span-2" : ""}`}>
      <dt className="text-xs text-[var(--ui-text-subtle)]">{label}</dt>
      <dd className={`mt-0.5 text-2xl font-semibold tabular-nums ${accent}`}>{value}</dd>
      {hint && <dd className="text-xs text-[var(--ui-text-subtle)]">{hint}</dd>}
      {children && <dd>{children}</dd>}
    </div>
  );
}
