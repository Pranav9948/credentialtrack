import Link from "next/link";
import type { ReactNode } from "react";
import type { ReportKind } from "@/server/training/reports";
import { type ActiveFilter, REPORT_TABS, tabHref } from "./report-format";
import { OrgSectionIcon } from "@/components/org-section-icons";

/**
 * Reporting dashboard building blocks (Stage 12.3), server-rendered. Colours come from the
 * design-system variables (--ui-*) and brand tokens, which have light and dark values.
 */

const reportInput = "ui-input py-1.5";
const labelClass = "flex flex-col gap-1.5 text-xs font-medium text-[var(--ui-text-subtle)]";

/** One line per report under its tab name (display only). */
const TAB_DESCRIPTIONS: Record<ReportKind, string> = {
  completion: "Enrollments and completion across programs and cohorts.",
  cohorts: "Figures for each cohort.",
  learners: "Each learner's progress toward the program requirements.",
  certificates: "Issued certificates with their status and expiry.",
};
const TAB_ICONS: Record<ReportKind, string> = {
  completion: "my-progress",
  cohorts: "cohorts",
  learners: "members",
  certificates: "certificates",
};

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
    <nav aria-label="Reports">
      {/* Cards on wide screens; a sideways-scrolling row on phones. */}
      <ul className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:grid-cols-2 sm:overflow-visible sm:px-0 sm:pb-0 lg:grid-cols-4">
        {REPORT_TABS.map((t) => {
          const current = t.kind === active;
          return (
            <li key={t.kind} className="w-56 shrink-0 sm:w-auto">
              <Link
                href={tabHref(slug, t.kind, shared)}
                aria-current={current ? "page" : undefined}
                className={`flex h-full flex-col gap-2 rounded-card border p-4 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-focus)] ${
                  current
                    ? "border-brand-500 bg-brand-50 shadow-card ring-1 ring-brand-500 dark:border-brand-400 dark:bg-brand-950 dark:ring-brand-400"
                    : "border-[var(--ui-border)] bg-[var(--ui-surface)] hover:border-[var(--ui-border-strong)] hover:bg-[var(--ui-surface-muted)]"
                }`}
              >
                <span className="flex items-center gap-2">
                  <OrgSectionIcon
                    name={TAB_ICONS[t.kind]}
                    className={`size-4 shrink-0 ${current ? "text-brand-700 dark:text-brand-300" : "text-[var(--ui-text-subtle)]"}`}
                  />
                  <span
                    className={`text-sm font-semibold ${current ? "text-brand-800 dark:text-brand-200" : "text-[var(--ui-text)]"}`}
                  >
                    {t.label}
                  </span>
                </span>
                <span className="text-xs leading-relaxed text-[var(--ui-text-muted)]">
                  {TAB_DESCRIPTIONS[t.kind]}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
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
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {items.map((i) => (
          <div key={i.label} className="ui-card px-4 py-3.5">
            <dt className="text-xs font-medium text-[var(--ui-text-subtle)]">{i.label}</dt>
            <dd className="mt-1 text-2xl font-semibold text-[var(--ui-text)] tabular-nums">
              {i.value}
            </dd>
            {i.hint && <dd className="text-xs text-[var(--ui-text-subtle)]">{i.hint}</dd>}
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
      <div className="hidden overflow-x-auto rounded-card border border-[var(--ui-border)] bg-[var(--ui-surface)] shadow-card md:block">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{caption}</caption>
          <thead className="border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-xs text-[var(--ui-text-subtle)]">
            <tr>
              {columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  className={`px-4 py-3 font-medium whitespace-nowrap ${c.numeric ? "text-right" : ""}`}
                >
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--ui-border)]">
            {rows.map((r) => (
              <tr key={rowKey(r)} className="align-top hover:bg-[var(--ui-surface-muted)]">
                {columns.map((c) => (
                  <td
                    key={c.key}
                    className={`px-4 py-3 ${c.numeric ? "text-right tabular-nums" : "break-words"}`}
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
        className="ui-card divide-y divide-[var(--ui-border)] overflow-hidden md:hidden"
      >
        {rows.map((r) => (
          <li key={rowKey(r)} className="p-4 text-sm">
            <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-1.5">
              {columns.map((c) => (
                <div key={c.key} className="contents">
                  <dt className="text-xs text-[var(--ui-text-subtle)]">{c.header}</dt>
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
  good: "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:ring-emerald-900",
  warn: "bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:ring-amber-900",
  bad: "bg-red-50 text-red-800 ring-red-200 dark:bg-red-950/60 dark:text-red-200 dark:ring-red-900",
  neutral:
    "bg-slate-100 text-slate-700 ring-slate-200 dark:bg-slate-800/70 dark:text-slate-200 dark:ring-slate-700",
} as const;
export type Tone = keyof typeof TONES;

export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}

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
    return (
      <p className="text-xs text-[var(--ui-text-subtle)]">
        No filters applied - showing everything.
      </p>
    );
  }
  return (
    <div
      role="group"
      aria-label="Active filters"
      className="flex flex-wrap items-center gap-2 text-xs"
    >
      <span className="font-medium text-[var(--ui-text-muted)]">Active filters:</span>
      {filters.map((f) => (
        <Link
          key={f.key}
          href={f.removeHref}
          className="inline-flex min-h-7 items-center gap-1 rounded-full border border-brand-200 bg-brand-50 px-2.5 text-brand-900 hover:bg-brand-100 dark:border-brand-800 dark:bg-brand-950 dark:text-brand-100 dark:hover:bg-brand-900"
        >
          {f.label}: <span className="font-medium">{f.value}</span>{" "}
          <span aria-hidden="true">×</span>
          <span className="sr-only"> (remove this filter)</span>
        </Link>
      ))}
      <Link href={clearHref} className="font-medium text-brand-700 underline dark:text-brand-300">
        Clear all filters
      </Link>
    </div>
  );
}

/** Values in the address that were not valid (and are therefore not applied). */
export function InvalidFilters({ messages }: { messages: readonly string[] }) {
  if (messages.length === 0) return null;
  return (
    <div
      role="alert"
      className="rounded-control border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-100"
    >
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
    <form method="get" action={action} aria-label="Report filters" className="ui-card p-4 sm:p-5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Object.entries(hidden).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        {children}
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--ui-border)] pt-4 sm:col-span-2 lg:col-span-4">
          <button type="submit" className="ui-btn ui-btn-primary min-h-10 text-sm">
            Apply filters
          </button>
          <Link href={clearHref} className="ui-btn ui-btn-ghost min-h-10 text-sm">
            Clear filters
          </Link>
        </div>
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
      <select name={name} defaultValue={value} className={reportInput}>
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
        className={reportInput}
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
    <nav aria-label="Pages" className="flex flex-wrap items-center gap-2 text-sm">
      {page > 1 && (
        <Link href={href(page - 1)} className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm">
          ← Previous
        </Link>
      )}
      {total > 0 && (
        <span className="px-2 text-[var(--ui-text-subtle)] tabular-nums">
          Page {page} of {pages}
        </span>
      )}
      {page > 1 && total === 0 && (
        <Link href={href(1)} className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm">
          First page
        </Link>
      )}
      {hasNext && (
        <Link href={href(page + 1)} className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm">
          Next →
        </Link>
      )}
    </nav>
  );
}

/** Empty state of a report. */
export function EmptyReport({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-card border border-dashed border-[var(--ui-border-strong)] bg-[var(--ui-surface)] px-6 py-10 text-center text-sm text-[var(--ui-text-muted)]">
      {children}
    </p>
  );
}
