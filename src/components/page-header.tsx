/** Standard page heading: small eyebrow, title, optional description and actions. */
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="flex min-w-0 flex-col gap-2">
        {eyebrow && (
          <p className="text-xs font-semibold tracking-wider text-brand-700 uppercase dark:text-brand-300">
            {eyebrow}
          </p>
        )}
        <h1 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)] sm:text-3xl">
          {title}
        </h1>
        {description && (
          <div className="max-w-2xl text-sm leading-relaxed text-[var(--ui-text-muted)]">
            {description}
          </div>
        )}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </header>
  );
}

/** Section heading with an optional count and right-hand content. */
export function SectionHeader({
  id,
  title,
  count,
  aside,
}: {
  id: string;
  title: string;
  count?: number;
  aside?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id={id} className="flex items-center gap-2 text-lg font-semibold text-[var(--ui-text)]">
        {title}
        {count !== undefined && (
          <span className="rounded-full bg-[var(--ui-surface-muted)] px-2 py-0.5 text-xs font-medium text-[var(--ui-text-muted)] tabular-nums ring-1 ring-[var(--ui-border)]">
            {count}
          </span>
        )}
      </h2>
      {aside}
    </div>
  );
}

/** Placeholder blocks shown while a page streams in. */
export function PageSkeleton({ blocks = ["h-28", "h-40"] }: { blocks?: string[] }) {
  return (
    <div className="flex animate-pulse flex-col gap-8 motion-reduce:animate-none" aria-busy="true">
      <p className="sr-only">Loading…</p>
      <div className="flex flex-col gap-3">
        <div className="h-3 w-28 rounded bg-[var(--ui-border)]" />
        <div className="h-8 w-64 max-w-full rounded bg-[var(--ui-border)]" />
        <div className="h-4 w-full max-w-md rounded bg-[var(--ui-border)]" />
      </div>
      {blocks.map((h, i) => (
        <div key={i} className={`${h} rounded-card bg-[var(--ui-border)]`} />
      ))}
    </div>
  );
}
