import type { ReactNode } from "react";
import type { CompletionRecord, RequirementInfo } from "@/server/training/progress";
import type { ProgressResult } from "@/server/training/progress-calc";
import {
  completionTarget,
  metLabel,
  progressLabel,
  requirementHint,
  requirementLabel,
  requirementStatus,
} from "./progress-format";
import { Badge, formatDate, formatMinutes, listClass } from "./ui";

/** Shared, server-rendered pieces of the progress screens (Stage 8.6). Display only. */

export function ProgressBar({ progress }: { progress: ProgressResult | null }) {
  const percent = progress?.applicable ? (progress.percent ?? 0) : null;
  return (
    <div className="flex min-w-40 flex-col gap-1">
      {percent !== null && (
        <div
          className="h-2 w-full rounded bg-zinc-200 dark:bg-zinc-800"
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`h-2 rounded ${progress?.complete ? "bg-green-600" : "bg-zinc-700 dark:bg-zinc-300"}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
      <span className="text-sm">
        {progressLabel(progress)}
        {metLabel(progress) && <span className="text-zinc-500"> · {metLabel(progress)}</span>}
      </span>
    </div>
  );
}

export function HoursSummary({
  approvedMinutes,
  pendingMinutes,
}: {
  approvedMinutes: number;
  pendingMinutes: number;
}) {
  return (
    <span className="text-sm">
      Approved: <strong>{formatMinutes(approvedMinutes)}</strong>
      <span className="text-zinc-500">
        {" "}
        · Pending review: {formatMinutes(pendingMinutes)} (does not count yet)
      </span>
    </span>
  );
}

/** Each requirement with ✓ / ✗ from the calculator's items (matched by requirement id). */
export function RequirementChecklist({
  requirements,
  progress,
  showHints = false,
}: {
  requirements: readonly RequirementInfo[];
  progress: ProgressResult | null;
  /** Learner view: one line explaining why an assessment or duration requirement is open. */
  showHints?: boolean;
}) {
  if (requirements.length === 0) {
    return <p className="text-sm text-zinc-500">No requirements configured for this program.</p>;
  }
  return (
    <ul className={listClass}>
      {requirements.map((r) => {
        const item = progress?.items.find((i) => i.requirementId === r.id);
        return (
          <li
            key={r.id}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 p-3 text-sm"
          >
            <span>
              <span aria-hidden className={item?.met ? "text-green-700" : "text-zinc-400"}>
                {item?.met ? "✓" : "○"}
              </span>{" "}
              {requirementLabel(r)}
              <span className="sr-only">{item?.met ? " (met)" : " (not met)"}</span>
            </span>
            <span className="text-zinc-500">{requirementStatus(r, item)}</span>
            {showHints && requirementHint(r, item) && (
              <span className="w-full text-xs text-zinc-500">{requirementHint(r, item)}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Completion history, active and revoked. `showNotes` only for staff (notes are internal);
 * `actions` renders per-row controls (e.g. Revoke) for active completions.
 */
export function CompletionHistory({
  completions,
  requirements,
  showNotes,
  actions,
}: {
  completions: readonly CompletionRecord[];
  requirements: readonly RequirementInfo[];
  showNotes: boolean;
  actions?: (c: CompletionRecord) => ReactNode;
}) {
  if (completions.length === 0) {
    return <p className="text-sm text-zinc-500">No completions recorded yet.</p>;
  }
  return (
    <ul className={listClass}>
      {completions.map((c) => (
        <li key={c.id} className="flex flex-wrap items-start justify-between gap-4 p-3 text-sm">
          <div className={c.status === "revoked" ? "text-zinc-500" : ""}>
            <p>
              <span className={c.status === "revoked" ? "line-through" : ""}>
                {completionTarget(c, requirements)}
              </span>{" "}
              <Badge>{c.status}</Badge>
            </p>
            <p className="text-xs text-zinc-500">
              Recorded {formatDate(c.recordedAt)}
              {c.revokedAt && ` · revoked ${formatDate(c.revokedAt)}`}
            </p>
            {showNotes && c.note && <p className="text-xs text-zinc-500">Note: {c.note}</p>}
          </div>
          {c.status === "active" && actions?.(c)}
        </li>
      ))}
    </ul>
  );
}
