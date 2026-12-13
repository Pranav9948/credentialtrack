"use client";

import Link from "next/link";
import { Fragment, useId, useMemo, useState } from "react";

/**
 * Learner rows of the cohort progress page (redesign). Display only: every value arrives already
 * worded by the server page (from the progress calculator and the existing formatters), and
 * nothing is calculated here. Search and the status tabs only narrow the rows that were loaded
 * with the page; they do not query anything.
 */

export interface LearnerRow {
  id: string;
  name: string;
  email: string | null;
  status: "active" | "completed" | "withdrawn";
  href: string;
  /** null: progress not applicable (no requirements configured). */
  percent: number | null;
  complete: boolean;
  /** "58%", "100% · complete", "No requirements configured", ... */
  progressLabel: string;
  /** "1 of 3 requirements met" or "". */
  metLabel: string;
  requirements: { id: string; label: string; met: boolean; status: string }[];
}

type StatusFilter = "all" | LearnerRow["status"];

const STATUS_LABEL: Record<LearnerRow["status"], string> = {
  active: "Active",
  completed: "Completed",
  withdrawn: "Withdrawn",
};

const STATUS_BADGE: Record<LearnerRow["status"], string> = {
  active:
    "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:ring-emerald-900",
  completed:
    "bg-sky-50 text-sky-800 ring-sky-200 dark:bg-sky-950/60 dark:text-sky-200 dark:ring-sky-900",
  withdrawn: "bg-[var(--ui-surface-muted)] text-[var(--ui-text-muted)] ring-[var(--ui-border)]",
};
const STATUS_DOT: Record<LearnerRow["status"], string> = {
  active: "bg-emerald-500 dark:bg-emerald-400",
  completed: "bg-sky-500 dark:bg-sky-400",
  withdrawn: "bg-slate-400",
};

export function LearnerProgressTable({ rows }: { rows: LearnerRow[] }) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const searchId = useId();
  const resultsId = useId();

  const counts = useMemo(() => {
    const c = { all: rows.length, active: 0, completed: 0, withdrawn: 0 };
    for (const r of rows) c[r.status] += 1;
    return c;
  }, [rows]);

  const q = query.trim().toLowerCase();
  const visible = rows.filter(
    (r) =>
      (status === "all" || r.status === status) &&
      (!q || r.name.toLowerCase().includes(q) || (r.email ?? "").toLowerCase().includes(q)),
  );
  const filtered = q !== "" || status !== "all";
  const reset = () => {
    setQuery("");
    setStatus("all");
  };
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div>
      {/* Toolbar */}
      <div className="flex flex-col gap-3 border-b border-[var(--ui-border)] px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
        <div
          role="group"
          aria-label="Filter by enrollment status"
          className="flex max-w-full gap-1 overflow-x-auto rounded-control bg-[var(--ui-surface-muted)] p-1 ring-1 ring-[var(--ui-border)]"
        >
          {(["all", "active", "completed", "withdrawn"] as const).map((key) => {
            const selected = status === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={selected}
                aria-controls={resultsId}
                onClick={() => setStatus(key)}
                className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md px-3 text-sm font-medium transition-colors ${
                  selected
                    ? "bg-[var(--ui-surface)] text-[var(--ui-text)] shadow-sm ring-1 ring-[var(--ui-border)]"
                    : "text-[var(--ui-text-muted)] hover:text-[var(--ui-text)]"
                }`}
              >
                {key === "all" ? "All" : STATUS_LABEL[key]}
                <span className="text-xs text-[var(--ui-text-subtle)] tabular-nums">
                  {counts[key]}
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <label htmlFor={searchId} className="sr-only">
            Search learners by name or email
          </label>
          <div className="relative sm:w-72">
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.8}
              strokeLinecap="round"
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--ui-text-subtle)]"
            >
              <path d="m20 20-4.2-4.2M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13Z" />
            </svg>
            <input
              id={searchId}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search name or email"
              autoComplete="off"
              aria-controls={resultsId}
              className="ui-input w-full pl-9"
            />
          </div>
          {filtered && (
            <button type="button" onClick={reset} className="ui-btn ui-btn-ghost min-h-9 text-sm">
              Clear filters
            </button>
          )}
        </div>
      </div>

      <div id={resultsId}>
        <p aria-live="polite" className="sr-only">
          {filtered ? `${visible.length} of ${rows.length} learners shown` : ""}
        </p>
        {filtered && visible.length > 0 && (
          <p className="border-b border-[var(--ui-border)] px-5 py-2 text-xs text-[var(--ui-text-muted)]">
            Showing {visible.length} of {rows.length} learners
            {status !== "all" && ` · ${STATUS_LABEL[status].toLowerCase()}`}
            {q && ` · matching “${query.trim()}”`}
          </p>
        )}

        {rows.length === 0 ? (
          <Empty title="No learners enrolled yet">
            Learners appear here once they are enrolled in this cohort.
          </Empty>
        ) : visible.length === 0 ? (
          <Empty title="No learners match">
            {q
              ? `No ${status === "all" ? "" : `${STATUS_LABEL[status].toLowerCase()} `}learners match “${query.trim()}”.`
              : `No ${STATUS_LABEL[status as LearnerRow["status"]].toLowerCase()} learners in this cohort.`}{" "}
            <button
              type="button"
              onClick={reset}
              className="font-medium text-[var(--ui-text)] underline underline-offset-4"
            >
              Clear filters
            </button>
          </Empty>
        ) : (
          <>
            {/* Table: large screens */}
            <table className="hidden w-full border-collapse text-left text-sm lg:table">
              <caption className="sr-only">Learner progress</caption>
              <thead className="border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-xs text-[var(--ui-text-subtle)]">
                <tr>
                  <th scope="col" className="w-[30%] px-5 py-2.5 font-medium">
                    Learner
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-medium">
                    Status
                  </th>
                  <th scope="col" className="w-56 px-3 py-2.5 font-medium">
                    Progress
                  </th>
                  <th scope="col" className="px-5 py-2.5">
                    <span className="sr-only">Details</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ui-border)]">
                {visible.map((r) => {
                  const expanded = open.has(r.id);
                  const detailsId = `req-${r.id}`;
                  return (
                    <Fragment key={r.id}>
                      <tr className="align-middle hover:bg-[var(--ui-surface-muted)]/60">
                        <td className="max-w-0 px-5 py-3.5">
                          <LearnerName row={r} />
                        </td>
                        <td className="px-3 py-3.5">
                          <StatusBadge status={r.status} />
                        </td>
                        <td className="px-3 py-3.5">
                          <Progress row={r} />
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          {r.requirements.length > 0 && (
                            <ToggleButton
                              expanded={expanded}
                              controls={detailsId}
                              name={r.name}
                              onClick={() => toggle(r.id)}
                            />
                          )}
                        </td>
                      </tr>
                      {expanded && (
                        <tr id={detailsId} className="bg-[var(--ui-surface-muted)]/50">
                          <td colSpan={4} className="px-5 pt-1 pb-4">
                            <Requirements row={r} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>

            {/* Cards: phones and tablets */}
            <ul className="divide-y divide-[var(--ui-border)] lg:hidden">
              {visible.map((r) => {
                const expanded = open.has(r.id);
                const detailsId = `req-card-${r.id}`;
                return (
                  <li key={r.id} className="flex flex-col gap-3 px-5 py-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <LearnerName row={r} />
                      </div>
                      <StatusBadge status={r.status} />
                    </div>
                    <Progress row={r} />
                    {r.requirements.length > 0 && (
                      <div>
                        <ToggleButton
                          expanded={expanded}
                          controls={detailsId}
                          name={r.name}
                          onClick={() => toggle(r.id)}
                        />
                        {expanded && (
                          <div
                            id={detailsId}
                            className="mt-3 rounded-control bg-[var(--ui-surface-muted)]/60 p-3 ring-1 ring-[var(--ui-border)]"
                          >
                            <Requirements row={r} />
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

function LearnerName({ row: r }: { row: LearnerRow }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span
        aria-hidden="true"
        className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-sm font-semibold text-[var(--ui-text-muted)] uppercase ring-1 ring-[var(--ui-border)]"
      >
        {r.name.replace(/^\(/, "").trim()[0] ?? "?"}
      </span>
      <div className="min-w-0">
        <Link
          href={r.href}
          className="block truncate font-medium text-[var(--ui-text)] hover:underline"
          title={r.name}
        >
          {r.name}
        </Link>
        {r.email && (
          <p className="truncate text-xs text-[var(--ui-text-muted)]" title={r.email}>
            {r.email}
          </p>
        )}
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: LearnerRow["status"] }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${STATUS_BADGE[status]}`}
    >
      <span aria-hidden="true" className={`size-1.5 rounded-full ${STATUS_DOT[status]}`} />
      {STATUS_LABEL[status]}
    </span>
  );
}

function Progress({ row: r }: { row: LearnerRow }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {r.percent !== null && (
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-[var(--ui-surface-muted)] ring-1 ring-[var(--ui-border)] ring-inset"
          role="progressbar"
          aria-label={`Progress of ${r.name}`}
          aria-valuenow={r.percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`h-full rounded-full ${
              r.complete ? "bg-emerald-500 dark:bg-emerald-400" : "bg-brand-600 dark:bg-brand-400"
            }`}
            style={{ width: `${r.percent}%` }}
          />
        </div>
      )}
      <p className="text-xs text-[var(--ui-text-muted)]">
        <span
          className={`font-semibold tabular-nums ${
            r.complete ? "text-emerald-700 dark:text-emerald-300" : "text-[var(--ui-text)]"
          }`}
        >
          {r.progressLabel}
        </span>
        {r.metLabel && <span> · {r.metLabel}</span>}
      </p>
    </div>
  );
}

function ToggleButton({
  expanded,
  controls,
  name,
  onClick,
}: {
  expanded: boolean;
  controls: string;
  name: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onClick}
      className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap text-brand-700 hover:bg-[var(--ui-surface-muted)] dark:text-brand-300"
    >
      {expanded ? "Hide requirements" : "Requirements"}
      <span className="sr-only"> for {name}</span>
      <svg
        aria-hidden="true"
        viewBox="0 0 20 20"
        fill="currentColor"
        className={`size-4 transition-transform ${expanded ? "rotate-180" : ""}`}
      >
        <path d="M5.2 7.5a.75.75 0 0 1 1.06.04L10 11.6l3.74-4.06a.75.75 0 1 1 1.1 1.02l-4.29 4.65a.75.75 0 0 1-1.1 0L5.16 8.56a.75.75 0 0 1 .04-1.06Z" />
      </svg>
    </button>
  );
}

function Requirements({ row: r }: { row: LearnerRow }) {
  return (
    <div className="flex flex-col gap-2">
      <ul className="grid gap-x-6 gap-y-1.5 text-sm md:grid-cols-2">
        {r.requirements.map((q) => (
          <li key={q.id} className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                q.met
                  ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                  : "ring-1 ring-[var(--ui-border)] ring-inset"
              }`}
            >
              {q.met ? "✓" : ""}
            </span>
            <span className="min-w-0">
              <span className="text-[var(--ui-text)]">{q.label}</span>
              <span className="sr-only">{q.met ? " (met)" : " (not met)"}</span>
              <span className="block text-xs text-[var(--ui-text-muted)]">{q.status}</span>
            </span>
          </li>
        ))}
      </ul>
      <Link
        href={r.href}
        className="self-start text-xs font-medium text-brand-700 hover:underline dark:text-brand-300"
      >
        Open full progress <span className="sr-only">for {r.name}</span>→
      </Link>
    </div>
  );
}

function Empty({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
      <span
        aria-hidden="true"
        className="flex size-11 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          className="size-5"
        >
          <path d="M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm-6 9a6 6 0 0 1 12 0M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.5a6 6 0 0 1 3 5.5" />
        </svg>
      </span>
      <p className="font-medium text-[var(--ui-text)]">{title}</p>
      <p className="max-w-sm text-sm text-[var(--ui-text-muted)]">{children}</p>
    </div>
  );
}
