/** Loading placeholder for organization pages: header, tab bar, then cards or a list. */
export function OrgPageSkeleton({
  cards = false,
  label = "Loading…",
}: {
  cards?: boolean;
  /** Announced to screen readers while the page loads. */
  label?: string;
}) {
  return (
    <div className="flex animate-pulse flex-col gap-8 motion-reduce:animate-none" aria-busy="true">
      <p role="status" className="sr-only">
        {label}
      </p>
      <div className="flex flex-col gap-4">
        <div className="h-4 w-28 rounded bg-[var(--ui-border)]" />
        <div className="flex items-center gap-4">
          <div className="size-14 rounded-control bg-[var(--ui-border)]" />
          <div className="flex flex-col gap-2">
            <div className="h-7 w-56 max-w-[60vw] rounded bg-[var(--ui-border)]" />
            <div className="h-4 w-32 rounded bg-[var(--ui-border)]" />
          </div>
        </div>
        <div className="h-11 w-full rounded bg-[var(--ui-border)]" />
      </div>
      {cards ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="h-36 rounded-card bg-[var(--ui-border)]" />
          ))}
        </div>
      ) : (
        <div className="h-72 rounded-card bg-[var(--ui-border)]" />
      )}
    </div>
  );
}
