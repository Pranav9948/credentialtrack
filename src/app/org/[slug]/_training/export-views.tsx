import Link from "next/link";
import { DOWNLOAD_NOTICES, type DownloadNotice } from "@/lib/report-exports/download-notices";
import {
  EXPORT_LIMITS,
  REPORT_EXPORT_TYPE_LABELS,
  type ReportExportStatus,
} from "@/lib/report-exports/model";
import type { ExportPage, MyExportItem, OrgExportItem } from "@/server/exports/service";
import { formatDateTime } from "./hours-audit-format";
import { formatBytes } from "./material-format";
import { EmptyReport, Pagination, Pill, ReportTable, type Column, type Tone } from "./report-ui";

/**
 * "My exports" (Stage 12.6): the signed-in user's own exports and - for owners and admins - the
 * organization's export metadata. Lists only: no report data, no storage keys, no filters.
 * Stage 12.5: a ready export the user may download links to /org/[slug]/exports/[id]/download
 * (the database checks again on every download). The organization list never has a download.
 */

const STATUS: Record<ReportExportStatus, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "neutral" },
  running: { label: "In progress", tone: "warn" },
  ready: { label: "Ready", tone: "good" },
  failed: { label: "Failed", tone: "bad" },
  expired: { label: "Expired", tone: "neutral" },
};

/** Text, not colour alone: the label says the status. */
export function ExportStatus({ status }: { status: ReportExportStatus }) {
  return <Pill tone={STATUS[status].tone}>{STATUS[status].label}</Pill>;
}

const when = (d: Date | null) => (d ? formatDateTime(d) : "—");
const number = (n: number | null) => (n === null ? "—" : n.toLocaleString("en-US"));
const size = (n: number | null) => (n === null ? "—" : formatBytes(n));
const what = (i: { reportType: MyExportItem["reportType"]; format: MyExportItem["format"] }) =>
  `${REPORT_EXPORT_TYPE_LABELS[i.reportType]} (${i.format.toUpperCase()})`;

function Outcome({
  item,
  downloadHref,
}: {
  item: MyExportItem;
  downloadHref: (id: string) => string;
}) {
  if (item.status === "failed") return <span>{item.failureMessage ?? "The export failed."}</span>;
  if (item.status === "expired") return <span>Expired - request a new export.</span>;
  if (item.status === "queued" && item.nextAttemptAt) {
    return (
      <span>
        Retrying (attempt {item.attempts + 1} of {item.maxAttempts}) after{" "}
        {formatDateTime(item.nextAttemptAt)}
      </span>
    );
  }
  if (item.status === "queued") return <span>Waiting to start.</span>;
  if (item.status === "running") return <span>Being created.</span>;
  if (item.downloadable) {
    return (
      <a
        href={downloadHref(item.exportId)}
        className="inline-block rounded-md border border-zinc-300 px-2 py-1 text-xs font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
      >
        Download {item.format.toUpperCase()}
        <span className="sr-only"> - {REPORT_EXPORT_TYPE_LABELS[item.reportType]}</span>
      </a>
    );
  }
  return <span>Not available to you.</span>;
}

const myColumns = (downloadHref: (id: string) => string): readonly Column<MyExportItem>[] => [
  { key: "report", header: "Report", cell: (i) => what(i) },
  { key: "status", header: "Status", cell: (i) => <ExportStatus status={i.status} /> },
  { key: "requested", header: "Requested", cell: (i) => when(i.createdAt) },
  { key: "started", header: "Started", cell: (i) => when(i.startedAt) },
  { key: "completed", header: "Completed", cell: (i) => when(i.completedAt) },
  { key: "expires", header: "Expires", cell: (i) => when(i.expiresAt) },
  { key: "rows", header: "Rows", numeric: true, cell: (i) => number(i.rowCount) },
  { key: "size", header: "Size", numeric: true, cell: (i) => size(i.sizeBytes) },
  {
    key: "outcome",
    header: "Details",
    cell: (i) => <Outcome item={i} downloadHref={downloadHref} />,
  },
];

/**
 * Stage 12.9: a refused download comes back here with ?download=<code> - one fixed, friendly
 * message (never anything taken from the address, never an internal message).
 */
export function DownloadNoticeBanner({ notice }: { notice: DownloadNotice }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
    >
      {DOWNLOAD_NOTICES[notice]}
    </div>
  );
}

/**
 * Stage 12.5 / 12.7: after "Export CSV" or "Export PDF", the page opens with ?export=<id>. A
 * short, accessible notice about that export (only if it is the user's own - it must be in their
 * list).
 */
export function ExportNotice({
  item,
  downloadHref,
}: {
  item: MyExportItem;
  downloadHref: (id: string) => string;
}) {
  const what = `${REPORT_EXPORT_TYPE_LABELS[item.reportType]} ${item.format.toUpperCase()}`;
  let text: string;
  if (item.status === "ready" && item.downloadable) text = `Your ${what} export is ready.`;
  else if (item.status === "queued" || item.status === "running") {
    text = `Your ${what} export is being created in the background. Refresh this page to see when it is ready.`;
  } else if (item.status === "failed") {
    text = `Your ${what} export could not be created. ${item.failureMessage ?? ""}`.trim();
  } else text = `Your ${what} export is no longer available.`;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 rounded-md border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm dark:border-zinc-800 dark:bg-zinc-900"
    >
      <span>{text}</span>
      {item.status === "ready" && item.downloadable && (
        <a href={downloadHref(item.exportId)} className="font-medium underline">
          Download {item.format.toUpperCase()}
        </a>
      )}
    </div>
  );
}

const ORG_COLUMNS: readonly Column<OrgExportItem>[] = [
  {
    key: "who",
    header: "Requested by",
    cell: (i) => (i.requestedByMe ? "You" : (i.requestedByName ?? "Former user")),
  },
  { key: "report", header: "Report", cell: (i) => what(i) },
  { key: "status", header: "Status", cell: (i) => <ExportStatus status={i.status} /> },
  { key: "requested", header: "Requested", cell: (i) => when(i.createdAt) },
  { key: "completed", header: "Completed", cell: (i) => when(i.completedAt) },
  { key: "expires", header: "Expires", cell: (i) => when(i.expiresAt) },
  { key: "rows", header: "Rows", numeric: true, cell: (i) => number(i.rowCount) },
  { key: "size", header: "Size", numeric: true, cell: (i) => size(i.sizeBytes) },
];

export function MyExportsScreen({
  page,
  href,
  downloadHref,
}: {
  page: ExportPage<MyExportItem>;
  href: (page: number) => string;
  /** The download address of one of the user's exports. */
  downloadHref: (id: string) => string;
}) {
  return (
    <section aria-labelledby="my-exports" className="flex flex-col gap-3">
      <h3 id="my-exports" className="text-lg font-semibold">
        My exports
      </h3>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        Exports you requested. Files are kept for {EXPORT_LIMITS.retentionDays} days after they are
        ready and can only be downloaded by you.
      </p>
      {page.items.length === 0 ? (
        <EmptyReport>
          {page.page > 1 ? (
            <>
              No exports on this page. <Link href={href(1)}>Go to the first page</Link>.
            </>
          ) : (
            "You have not requested any exports yet."
          )}
        </EmptyReport>
      ) : (
        <ReportTable
          caption="My exports"
          columns={myColumns(downloadHref)}
          rows={page.items}
          rowKey={(i) => i.exportId}
        />
      )}
      <Pagination
        page={page.page}
        pageSize={page.pageSize}
        total={page.total}
        hasNext={page.hasNext}
        href={href}
      />
    </section>
  );
}

export function OrganizationExportsScreen({
  page,
  href,
}: {
  page: ExportPage<OrgExportItem>;
  href: (page: number) => string;
}) {
  return (
    <section aria-labelledby="org-exports" className="flex flex-col gap-3">
      <h3 id="org-exports" className="text-lg font-semibold">
        All exports in this organization
      </h3>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        For oversight: who exported what and when. Only the person who requested an export can
        download it.
      </p>
      {page.items.length === 0 ? (
        <EmptyReport>No exports have been requested in this organization.</EmptyReport>
      ) : (
        <ReportTable
          caption="All exports in this organization"
          columns={ORG_COLUMNS}
          rows={page.items}
          rowKey={(i) => i.exportId}
        />
      )}
      <Pagination
        page={page.page}
        pageSize={page.pageSize}
        total={page.total}
        hasNext={page.hasNext}
        href={href}
      />
    </section>
  );
}
