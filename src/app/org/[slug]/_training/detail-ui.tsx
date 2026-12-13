import Link from "next/link";
import type { ReactNode } from "react";
import { OrgSectionIcon } from "@/components/org-section-icons";

/**
 * Presentation pieces shared by the redesigned detail pages (program, cohort). Display only:
 * no data loading and no actions.
 */

/** Breadcrumb trail; the last item is the current page. */
export function Breadcrumb({
  items,
  current,
}: {
  items: { href: string; label: string }[];
  current: string;
}) {
  return (
    <nav aria-label="Breadcrumb" className="text-sm text-[var(--ui-text-muted)]">
      <ol className="flex min-w-0 flex-wrap items-center gap-1.5">
        {items.map((item) => (
          <li key={item.href} className="flex items-center gap-1.5">
            <Link href={item.href} className="hover:text-[var(--ui-text)] hover:underline">
              {item.label}
            </Link>
            <span aria-hidden="true" className="text-[var(--ui-text-subtle)]">
              /
            </span>
          </li>
        ))}
        <li aria-current="page" className="min-w-0 truncate font-medium text-[var(--ui-text)]">
          {current}
        </li>
      </ol>
    </nav>
  );
}

/** A card section with a title (and optional count and description). */
export function Panel({
  id,
  title,
  count,
  description,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  description?: string;
  children: ReactNode;
}) {
  const titleId = `${id}-title`;
  return (
    <section id={id} aria-labelledby={titleId} className="ui-card scroll-mt-24 overflow-hidden">
      <div className="border-b border-[var(--ui-border)] px-5 py-4">
        <h3 id={titleId} className="flex items-center gap-2 font-semibold text-[var(--ui-text)]">
          {title}
          {count !== undefined && (
            <span className="rounded-full bg-[var(--ui-surface-muted)] px-2 py-0.5 text-xs font-medium text-[var(--ui-text-muted)] tabular-nums ring-1 ring-[var(--ui-border)]">
              {count}
            </span>
          )}
        </h3>
        {description && <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** Shaded area at the bottom of a Panel, usually holding a form. */
export function PanelFooter({
  id,
  title,
  children,
}: {
  id?: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      className="scroll-mt-24 border-t border-[var(--ui-border)] bg-[var(--ui-surface-muted)]/50 px-5 py-5"
    >
      <h4 className="mb-3 text-sm font-semibold text-[var(--ui-text)]">{title}</h4>
      {children}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  children,
}: {
  icon: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      <span
        aria-hidden="true"
        className="flex size-11 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
      >
        <OrgSectionIcon name={icon} className="size-5" />
      </span>
      <p className="font-medium text-[var(--ui-text)]">{title}</p>
      <p className="max-w-sm text-sm text-[var(--ui-text-muted)]">{children}</p>
    </div>
  );
}

/** One summary number; render inside a <ul>. */
export function StatTile({
  label,
  value,
  hint,
}: {
  label: string;
  value: ReactNode;
  hint?: string;
}) {
  return (
    <li className="ui-card px-4 py-3">
      <p className="text-xs text-[var(--ui-text-subtle)]">{label}</p>
      <p className="mt-0.5 text-2xl font-semibold text-[var(--ui-text)] tabular-nums">{value}</p>
      {hint && <p className="mt-0.5 text-xs text-[var(--ui-text-subtle)]">{hint}</p>}
    </li>
  );
}

/** One label/value line of a <dl>. */
export function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 px-5 py-3">
      <dt className="shrink-0 text-[var(--ui-text-subtle)]">{label}</dt>
      <dd className="min-w-0 text-right text-[var(--ui-text)]">{children}</dd>
    </div>
  );
}

export function NotSet() {
  return <span className="text-[var(--ui-text-subtle)] italic">Not set</span>;
}
