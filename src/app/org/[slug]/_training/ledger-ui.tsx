import Link from "next/link";
import type { LedgerEntry, LedgerTotals } from "@/server/training/ledger";
import { HOUR_CATEGORY_LABELS } from "./hours-format";
import { Badge, formatDate, formatMinutes } from "./ui";

/**
 * Shared, server-rendered pieces of the approved-hours ledger (Stage 10.6). Display only.
 * Revoked entries are shown struck through and marked "Not counted"; they never add to the
 * running total or the category totals (the loader decides that, not this component).
 */

export function LedgerTotalsSummary({ totals }: { totals: LedgerTotals }) {
  const used = totals.byCategory.filter((c) => c.approvedMinutes > 0);
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>
        Approved total: <strong>{formatMinutes(totals.approvedMinutes)}</strong>
        {totals.revokedMinutes > 0 && (
          <span className="text-zinc-500">
            {" "}
            · Revoked (not counted): {formatMinutes(totals.revokedMinutes)}
          </span>
        )}
      </p>
      {used.length > 0 && (
        <table className="w-full max-w-md text-left">
          <caption className="sr-only">Approved hours by category</caption>
          <thead className="text-zinc-500">
            <tr>
              <th className="py-1 font-normal">Category</th>
              <th className="py-1 text-right font-normal">Approved</th>
            </tr>
          </thead>
          <tbody>
            {used.map((c) => (
              <tr key={c.category} className="border-t border-zinc-200 dark:border-zinc-800">
                <td className="py-1">{HOUR_CATEGORY_LABELS[c.category]}</td>
                <td className="py-1 text-right">{formatMinutes(c.approvedMinutes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function LedgerTable({
  entries,
  noReviewerLabel = "(former member)",
  historyHref,
}: {
  entries: readonly LedgerEntry[];
  noReviewerLabel?: string;
  /** Stage 10.7: link each date to the entry's history page. */
  historyHref?: (entryId: string) => string;
}) {
  if (entries.length === 0) {
    return <p className="text-sm text-zinc-500">No approved hours yet.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">Approved hours in date order, with a running total</caption>
        <thead className="text-zinc-500">
          <tr>
            <th className="py-1 pr-3 font-normal">Date</th>
            <th className="py-1 pr-3 font-normal">Category</th>
            <th className="py-1 pr-3 font-normal">Activity</th>
            <th className="py-1 pr-3 text-right font-normal">Hours</th>
            <th className="py-1 pr-3 font-normal">Approved by</th>
            <th className="py-1 pr-3 font-normal">Approved on</th>
            <th className="py-1 text-right font-normal">Running total</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr
              key={e.id}
              className={`border-t border-zinc-200 align-top dark:border-zinc-800 ${e.counted ? "" : "text-zinc-500"}`}
            >
              <td className="py-1 pr-3 whitespace-nowrap">
                {historyHref ? (
                  <Link href={historyHref(e.id)} className="underline" title="View history">
                    {e.activityDate}
                  </Link>
                ) : (
                  e.activityDate
                )}
              </td>
              <td className="py-1 pr-3">{HOUR_CATEGORY_LABELS[e.category]}</td>
              <td className="py-1 pr-3">
                <span className="whitespace-pre-wrap">{e.description}</span>
                {!e.counted && (
                  <span className="mt-1 block text-red-700">
                    <Badge>revoked</Badge> Approval revoked {formatDate(e.revokedAt)}
                    {e.revocationReason ? `: ${e.revocationReason}` : ""}
                  </span>
                )}
              </td>
              <td className={`py-1 pr-3 text-right ${e.counted ? "" : "line-through"}`}>
                {formatMinutes(e.minutes)}
              </td>
              <td className="py-1 pr-3">
                {e.reviewer ? e.reviewer.name || "(no name)" : noReviewerLabel}
              </td>
              <td className="py-1 pr-3 whitespace-nowrap">{formatDate(e.reviewedAt)}</td>
              <td className="py-1 text-right whitespace-nowrap">
                {e.counted ? formatMinutes(e.runningApprovedMinutes) : "Not counted"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
