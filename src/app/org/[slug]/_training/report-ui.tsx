import Link from "next/link";
import type { ReactNode } from "react";
import type { ReportKind } from "@/server/training/reports";
import { type ActiveFilter, REPORT_TABS, tabHref } from "./report-format";
import { inputClass } from "./ui";
import { filterLabelClass } from "./ui-classes";

/**
 * Reporting dashboard building blocks (Stage 12.3), server-rendered. Colors always come in
 * light/dark pairs (the project's zinc palette), never as fixed values.
 */

const tabBase = "rounded-t-md border-b-2 px-3 py-2 text-sm whitespace-nowrap";

/**
 * The report tabs. Each tab is a link to its own address (so it can be bookmarked and the back
 * button works) and only the selected report is loaded. Marked up as navigation with
 * aria-current, which is the accessible pattern for tabs that are links.
 */
export function ReportTabs({
  slug,
  active,
  shared,
}: {
  slug: string;
  active: ReportKind;
  shared: { program?: string; cohort?: string };
}) {
  return (
    <nav aria-label="Reports" className="border-b border-zinc-200 dark:border-zinc-800">
      <ul className="-mb-px flex flex-wrap gap-1">
        {REPORT_TABS.map((t) => {
          const current = t.kind === active;
          return (
            <li key={t.kind}>
              <Link
                href={tabHref(slug, t.kind, shared)}
                aria-current={current ? "page" : undefined}
                className={`${tabBase} block ${
                  current
                    ? "border-zinc-900 font-semibold text-zinc-900 dark:border-zinc-100 dark:text-zinc-100"
                    : "border-transparent text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 dark:text-zinc-400 dark:hover:border-zinc-700 dark:hover:text-zinc-100"
                }`}
              >
                {t.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Two-way switch (e.g. hours summary / entries), as links. */
export function ViewSwitch({
  label,
  options,
}: {
  label: string;
  options: readonly { key: string; label: string; href: string; current: boolean }[];
}) {
  return (
    <nav aria-label={label} className="flex flex-wrap gap-2 text-sm">
      {options.map((o) => (
        <Link
          key={o.key}
          href={o.href}
          aria-current={o.current ? "page" : undefined}
          className={`rounded-full border px-3 py-1 ${
            o.current
              ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
              : "border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
          }`}
        >
          {o.label}
        </Link>
      ))}
    </nav>
  );
}

export interface SummaryItem {
  label: string;
  value: string | number;
  hint?: string;
}

/** Compact figure cards. Values come straight from the database (never page sums). */
export function SummaryCards({ title, items }: { title: string; items: readonly SummaryItem[] }) {
  return (
    <section aria-label={title}>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {items.map((i) => (
          <div
            key={i.label}
            className="rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-950"
          >
            <dt className="text-xs text-zinc-600 dark:text-zinc-400">{i.label}</dt>
            <dd className="text-xl font-semibold tabular-nums">{i.value}</dd>
            {i.hint && <dd className="text-xs text-zinc-500">{i.hint}</dd>}
          </div>
        ))}
      </dl>
    </section>
  );
}

export interface Column<T> {
  key: string;
  header: string;
  cell: (row: T) => ReactNode;
  /** Right-align numbers. */
  numeric?: boolean;
}

/**
 * A report table that stays readable on every screen: a real table from the `md` breakpoint
 * (inside its own horizontal scroll area, so the page itself never scrolls sideways) and one
 * card per row on phones, with each value labelled.
 */
export function ReportTable<T>({
  caption,
  columns,
  rows,
  rowKey,
}: {
  caption: string;
  columns: readonly Column<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
}) {
  return (
    <div>
      <div className="hidden overflow-x-auto rounded-lg border border-zinc-200 md:block dark:border-zinc-800">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{caption}</caption>
          <thead className="bg-zinc-50 text-xs text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
            <tr>
              {columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  className={`px-3 py-2 font-medium ${c.numeric ? "text-right" : ""}`}
                >
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {rows.map((r) => (
              <tr key={rowKey(r)} className="align-top">
                {columns.map((c) => (
                  <td
                    key={c.key}
                    className={`px-3 py-2 ${c.numeric ? "text-right tabular-nums" : "break-words"}`}
                  >
                    {c.cell(r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul
        aria-label={caption}
        className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 md:hidden dark:divide-zinc-800 dark:border-zinc-800"
      >
        {rows.map((r) => (
          <li key={rowKey(r)} className="p-3 text-sm">
            <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-1">
              {columns.map((c) => (
                <div key={c.key} className="contents">
                  <dt className="text-xs text-zinc-600 dark:text-zinc-400">{c.header}</dt>
                  <dd className="min-w-0 break-words">{c.cell(r)}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    </div>
  );
}

const TONES = {
  good: "bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-100",
  warn: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  bad: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-100",
  neutral: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
} as const;
export type Tone = keyof typeof TONES;

export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}

/** Pending/rejected/withdrawn/revoked hours never get the "approved" (green) tone. */
export const HOUR_STATUS_TONES: Record<string, Tone> = {
  submitted: "warn",
  approved: "good",
  rejected: "bad",
  withdrawn: "neutral",
  revoked: "bad",
};
export const ELIGIBILITY_TONES: Record<string, Tone> = {
  eligible: "good",
  requirements_not_met: "warn",
  withdrawn: "neutral",
  no_requirements: "neutral",
};

/** "Active filters: Program: Alpha ×, Status: Pending review ×  Clear all filters". */
export function ActiveFilters({
  filters,
  clearHref,
}: {
  filters: readonly ActiveFilter[];
  clearHref: string;
}) {
  if (filters.length === 0) {
    return <p className="text-xs text-zinc-500">No filters applied - showing everything.</p>;
  }
  return (
    <div
      role="group"
      aria-label="Active filters"
      className="flex flex-wrap items-center gap-2 text-xs"
    >
      <span className="font-medium text-zinc-700 dark:text-zinc-300">Active filters:</span>
      {filters.map((f) => (
        <Link
          key={f.key}
          href={f.removeHref}
          className="rounded-full border border-zinc-300 px-2 py-0.5 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
        >
          {f.label}: <span className="font-medium">{f.value}</span>{" "}
          <span aria-hidden="true">×</span>
          <span className="sr-only"> (remove this filter)</span>
        </Link>
      ))}
      <Link href={clearHref} className="font-medium underline">
        Clear all filters
      </Link>
    </div>
  );
}

/** Values in the address that were not valid (and are therefore not applied). */
export function InvalidFilters({ messages }: { messages: readonly string[] }) {
  if (messages.length === 0) return null;
  return (
    <div role="alert" className="text-sm text-amber-700 dark:text-amber-300">
      <p className="font-medium">
        Some filters were not valid and were NOT applied - the results below do not use them:
      </p>
      <ul className="list-disc pl-5">
        {[...new Set(messages)].map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
    </div>
  );
}

const labelClass = filterLabelClass;

/**
 * The filter form: a plain GET form, so every view has its own address. It has no `page`
 * field, so applying filters always starts again on page 1.
 */
export function FilterForm({
  action,
  hidden,
  clearHref,
  children,
}: {
  action: string;
  hidden: Record<string, string>;
  clearHref: string;
  children: ReactNode;
}) {
  return (
    <form
      method="get"
      action={action}
      aria-label="Report filters"
      className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
    >
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {children}
      <div className="flex flex-wrap items-end gap-3 sm:col-span-2 lg:col-span-4">
        <button
          type="submit"
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          Apply filters
        </button>
        <Link href={clearHref} className="text-sm underline">
          Clear filters
        </Link>
      </div>
    </form>
  );
}

export function SelectFilter({
  label,
  name,
  value,
  options,
}: {
  label: string;
  name: string;
  value: string;
  options: readonly { value: string; label: string }[];
}) {
  return (
    <label className={labelClass}>
      {label}
      <select name={name} defaultValue={value} className={inputClass}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function TextFilter({
  label,
  name,
  value,
  maxLength,
  placeholder,
}: {
  label: string;
  name: string;
  value: string | undefined;
  maxLength: number;
  placeholder?: string;
}) {
  return (
    <label className={labelClass}>
      {label}
      <input
        name={name}
        type="search"
        defaultValue={value ?? ""}
        maxLength={maxLength}
        placeholder={placeholder}
        autoComplete="off"
        className={inputClass}
      />
    </label>
  );
}

export const PAGE_SIZE_OPTIONS = [25, 50, 100].map((n) => ({ value: String(n), label: String(n) }));

/** "← Previous · Page 2 of 5 · Next →" (links keep every filter). */
export function Pagination({
  page,
  pageSize,
  total,
  hasNext,
  href,
}: {
  page: number;
  pageSize: number;
  total: number;
  hasNext: boolean;
  href: (page: number) => string;
}) {
  if (total === 0 && page === 1) return null;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <nav aria-label="Pages" className="flex flex-wrap items-center gap-4 text-sm">
      {page > 1 && (
        <Link href={href(page - 1)} className="underline">
          ← Previous
        </Link>
      )}
      {total > 0 && (
        <span className="text-zinc-500">
          Page {page} of {pages}
        </span>
      )}
      {page > 1 && total === 0 && (
        <Link href={href(1)} className="underline">
          First page
        </Link>
      )}
      {hasNext && (
        <Link href={href(page + 1)} className="underline">
          Next →
        </Link>
      )}
    </nav>
  );
}

/** Empty state of a report. */
export function EmptyReport({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-dashed border-zinc-300 p-6 text-center text-sm text-zinc-600 dark:border-zinc-700 dark:text-zinc-400">
      {children}
    </p>
  );
}
