"use client";

import { useEffect, useRef, useState } from "react";
import { formatMinutes } from "./format";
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

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-500">
        <StatusPill state={view.state} />
        <span>{source}</span>
        {view.state.kind === "ended" && view.state.end === "unavailable" && (
          <button
            type="button"
            onClick={() => controller.current?.retry()}
            className="rounded border border-zinc-300 px-2 py-0.5 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            Try again
          </button>
        )}
      </div>
      <EndedMessage state={view.state} />
      <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
        <Stat label="Active learners" value={summary.activeLearners} />
        <Stat label="Completed" value={summary.completedLearners} />
        <Stat label="Withdrawn" value={summary.withdrawnLearners} />
        <Stat
          label="Average progress"
          value={summary.averagePercent === null ? "—" : `${summary.averagePercent}%`}
        />
        <Stat
          label="All requirements met"
          value={summary.allRequirementsMet === null ? "—" : summary.allRequirementsMet}
        />
        <Stat label="Approved hours" value={formatMinutes(summary.approvedMinutes)} />
        <Stat label="Pending review" value={formatMinutes(summary.pendingMinutes)} />
      </dl>
    </div>
  );
}

const utc = (iso: string) => iso.slice(0, 16).replace("T", " ");

const STATUS: Record<LiveState["kind"], { label: string; dot: string }> = {
  connecting: { label: "Connecting…", dot: "bg-zinc-400" },
  live: { label: "Live", dot: "bg-green-600" },
  reconnecting: { label: "Reconnecting…", dot: "bg-amber-500" },
  paused: { label: "Paused - live updates temporarily unavailable", dot: "bg-amber-500" },
  ended: { label: "Live updates stopped", dot: "bg-zinc-400" },
};

function StatusPill({ state }: { state: LiveState }) {
  const s = STATUS[state.kind];
  return (
    <span role="status" className="inline-flex items-center gap-1.5">
      <span aria-hidden className={`inline-block h-2 w-2 rounded-full ${s.dot}`} />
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
  return <p className="text-sm text-zinc-600 dark:text-zinc-400">{text}</p>;
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
      <dt className="text-zinc-500">{label}</dt>
      <dd className="text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
