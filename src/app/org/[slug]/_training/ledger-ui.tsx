import Link from "next/link";
import type {
  LedgerEntry,
  LedgerPerson,
  LedgerTotals,
  RevokedLedgerEntry,
} from "@/server/training/ledger";
import { HOUR_CATEGORY_LABELS } from "./hours-format";
import { formatDate, formatMinutes } from "./ui";

/**
 * Shared, server-rendered pieces of the approved-hours ledger (Stage 10.6). Display only: the
 * loader (buildLedger) decides what counts. Approved entries and revoked approvals are separate
 * lists; revoked ones never add to the running total or the category totals.
 */

const personName = (p: LedgerPerson, missing: string) => (p ? p.name || "(no name)" : missing);

export function LedgerTotalsSummary({ totals }: { totals: LedgerTotals }) {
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
      {/* All five categories, always - 0 when there are no approved minutes. */}
      <table className="w-full max-w-md text-left">
        <caption className="sr-only">Approved hours by category</caption>
        <thead className="text-zinc-500">
          <tr>
            <th className="py-1 font-normal">Category</th>
            <th className="py-1 text-right font-normal">Approved</th>
          </tr>
        </thead>
        <tbody>
          {totals.byCategory.map((c) => (
            <tr
              key={c.category}
              className={`border-t border-zinc-200 dark:border-zinc-800 ${c.approvedMinutes === 0 ? "text-zinc-500" : ""}`}
            >
              <td className="py-1">{HOUR_CATEGORY_LABELS[c.category]}</td>
              <td className="py-1 text-right">{formatMinutes(c.approvedMinutes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DateCell({
  entry,
  historyHref,
}: {
  entry: { id: string; activityDate: string };
  historyHref?: (entryId: string) => string;
}) {
  return (
    <td className="py-1 pr-3 whitespace-nowrap">
      {historyHref ? (
        <Link href={historyHref(entry.id)} className="underline" title="View history">
          {entry.activityDate}
        </Link>
      ) : (
        entry.activityDate
      )}
    </td>
  );
}

/** Approved entries, in ledger order, with the running approved total. */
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
            <tr key={e.id} className="border-t border-zinc-200 align-top dark:border-zinc-800">
              <DateCell entry={e} historyHref={historyHref} />
              <td className="py-1 pr-3">{HOUR_CATEGORY_LABELS[e.category]}</td>
              <td className="py-1 pr-3 whitespace-pre-wrap">{e.description}</td>
              <td className="py-1 pr-3 text-right">{formatMinutes(e.minutes)}</td>
              <td className="py-1 pr-3">{personName(e.reviewer, noReviewerLabel)}</td>
              <td className="py-1 pr-3 whitespace-nowrap">{formatDate(e.reviewedAt)}</td>
              <td className="py-1 text-right whitespace-nowrap">
                {formatMinutes(e.runningApprovedMinutes)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Stage 10.6: revoked approvals, shown separately - never counted. */
export function RevokedTable({
  entries,
  noPersonLabel = "(former member)",
  historyHref,
}: {
  entries: readonly RevokedLedgerEntry[];
  noPersonLabel?: string;
  historyHref?: (entryId: string) => string;
}) {
  if (entries.length === 0) {
    return <p className="text-sm text-zinc-500">No approvals have been revoked.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">Revoked approvals - these hours do not count</caption>
        <thead className="text-zinc-500">
          <tr>
            <th className="py-1 pr-3 font-normal">Date</th>
            <th className="py-1 pr-3 font-normal">Category</th>
            <th className="py-1 pr-3 font-normal">Activity</th>
            <th className="py-1 pr-3 text-right font-normal">Hours (not counted)</th>
            <th className="py-1 pr-3 font-normal">Revoked on</th>
            <th className="py-1 pr-3 font-normal">Revoked by</th>
            <th className="py-1 font-normal">Reason</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id} className="border-t border-zinc-200 align-top dark:border-zinc-800">
              <DateCell entry={e} historyHref={historyHref} />
              <td className="py-1 pr-3">{HOUR_CATEGORY_LABELS[e.category]}</td>
              <td className="py-1 pr-3 whitespace-pre-wrap">
                {e.description}
                <span className="mt-1 block text-xs text-zinc-500">
                  Originally approved {formatDate(e.reviewedAt)} by{" "}
                  {personName(e.reviewer, noPersonLabel)}
                </span>
              </td>
              <td className="py-1 pr-3 text-right text-zinc-500 line-through">
                {formatMinutes(e.minutes)}
              </td>
              <td className="py-1 pr-3 whitespace-nowrap">{formatDate(e.revokedAt)}</td>
              <td className="py-1 pr-3">{personName(e.revoker, noPersonLabel)}</td>
              <td className="py-1 whitespace-pre-wrap text-red-700">{e.revocationReason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
