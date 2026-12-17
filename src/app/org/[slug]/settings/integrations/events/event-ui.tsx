import Link from "next/link";
import { Badge } from "@/components/badges";
import type { EventListItem } from "@/server/integrations/events";
import { formatTime } from "../format";
import { EVENT_STATUS, attemptsText, eventsPath, pausedText, shortId } from "./event-format";

/** Presentational parts of the event pages (Stage 13.6 Gate 3). The pages check access and load. */
export function EventStatusBadge({ status }: { status: EventListItem["status"] }) {
  const s = EVENT_STATUS[status];
  return (
    <Badge tone={s.tone} dot>
      {s.label}
    </Badge>
  );
}

export function BackLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      className="text-sm font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text)] hover:underline"
    >
      ← {children}
    </Link>
  );
}

const COLUMNS = ["Event", "Received", "Status", "Attempts", "Last processing", "Next retry"];
const cell = "text-xs break-words lg:px-4 lg:py-4 lg:align-top lg:text-sm";

/** The column name in front of a value on small screens, where the table header is hidden. */
function SmallLabel({ children }: { children: React.ReactNode }) {
  return <span className="text-[var(--ui-text-subtle)] lg:hidden">{children}: </span>;
}

/** A table on wide screens, one block per event on small ones. */
export function EventTable({ slug, items }: { slug: string; items: EventListItem[] }) {
  return (
    <div className="ui-card overflow-hidden">
      <table className="w-full border-collapse text-left text-sm">
        <caption className="sr-only">Events, newest first</caption>
        <thead className="hidden border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-xs tracking-wide text-[var(--ui-text-subtle)] uppercase lg:table-header-group">
          <tr>
            {COLUMNS.map((c) => (
              <th key={c} scope="col" className="px-4 py-3 font-medium">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--ui-border)] text-[var(--ui-text-muted)]">
          {items.map((e) => {
            const paused = pausedText(e);
            return (
              <tr
                key={e.id}
                className="flex flex-col gap-1.5 p-4 sm:p-5 lg:table-row lg:p-0 lg:hover:bg-[var(--ui-surface-muted)]"
              >
                <td className="lg:px-4 lg:py-4 lg:align-top">
                  <Link
                    href={`${eventsPath(slug)}/${e.id}`}
                    className="font-medium break-words text-[var(--ui-text)] hover:underline"
                  >
                    {e.type} <span className="font-mono text-xs">{shortId(e.id)}</span>
                  </Link>
                  <p className="text-xs [overflow-wrap:anywhere]">
                    {e.integration.name}
                    {e.integration.status !== "active" && ` (${e.integration.status})`}
                  </p>
                </td>
                <td className={cell}>
                  <SmallLabel>Received</SmallLabel>
                  {formatTime(e.receivedAt)}
                </td>
                <td className={`${cell} lg:max-w-xs`}>
                  <EventStatusBadge status={e.status} />
                  {e.reason && <p className="mt-1 text-xs">{e.reason}</p>}
                  {paused && <p className="mt-1 text-xs">{paused}</p>}
                </td>
                <td className={cell}>
                  <SmallLabel>Attempts</SmallLabel>
                  {attemptsText(e)}
                </td>
                <td className={cell}>
                  <SmallLabel>Last processing</SmallLabel>
                  {formatTime(e.lastProcessedAt)}
                </td>
                <td className={cell}>
                  <SmallLabel>Next retry</SmallLabel>
                  {formatTime(e.nextRetryAt)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
