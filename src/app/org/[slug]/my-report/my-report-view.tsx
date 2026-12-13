import Link from "next/link";
import type { ReactNode } from "react";
import { Badge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import type { DownloadNotice } from "@/lib/report-exports/download-notices";
import {
  EXPORT_LIMITS,
  REPORT_EXPORT_TYPE_LABELS,
  type ReportExportStatus,
} from "@/lib/report-exports/model";
import type { MemberRole } from "@/server/authz/permissions";
import type { ExportPage, MyExportItem } from "@/server/exports/service";
import type { MyReportItem } from "@/server/training/reports";
import { createEvidencePackAction } from "../reports/export-actions";
import { ActionForm } from "../_training/action-form";
import { ServiceUnavailable, StateBadge } from "../_training/certificate-ui";
import { EmptyState } from "../_training/detail-ui";
import { DownloadNoticeBanner, ExportNotice } from "../_training/export-views";
import { formatDateTime } from "../_training/format";
import { formatBytes } from "../_training/material-format";
import {
  ASSESSMENT_STATUS_LABELS,
  ELIGIBILITY_LABELS,
  ENROLLMENT_STATUS_LABELS,
  certificateDisplayState,
} from "../_training/report-format";
import { Pagination } from "../_training/report-ui";
import { DownloadPackButton } from "./download-pack-button";

/**
 * A learner's own report (redesign of the Stage 12.3 / 12.8 page). Display only: the figures
 * come from app.my_report (one row per enrollment) and the packs from app.my_report_exports;
 * "Create evidence pack" and "Download" use the same Server Action and route as before.
 * Nothing here calculates progress, eligibility or totals.
 */

const ENROLLMENT_TONE: Record<string, "success" | "info" | "neutral"> = {
  active: "success",
  completed: "info",
  withdrawn: "neutral",
};
const ELIGIBILITY_TONE: Record<string, "success" | "warning" | "neutral"> = {
  eligible: "success",
  requirements_not_met: "warning",
  withdrawn: "neutral",
  no_requirements: "neutral",
};
const ASSESSMENT_TONE: Record<string, "success" | "warning" | "neutral"> = {
  passed_all: "success",
  in_progress: "warning",
  none_required: "neutral",
};
/** Same labels as the shared exports list. */
const EXPORT_STATUS: Record<
  ReportExportStatus,
  { label: string; tone: "neutral" | "info" | "success" | "danger" }
> = {
  queued: { label: "Queued", tone: "neutral" },
  running: { label: "In progress", tone: "info" },
  ready: { label: "Ready", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  expired: { label: "Expired", tone: "neutral" },
};

const linkButton = "ui-btn ui-btn-secondary min-h-10 px-3 text-sm";

export function MyReportView({
  slug: s,
  orgName,
  role,
  items,
  exports,
  notice,
  downloadNotice,
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  /** null: the report is temporarily unavailable. */
  items: MyReportItem[] | null;
  /** null: the evidence pack list is temporarily unavailable. */
  exports: ExportPage<MyExportItem> | null;
  /** The pack just requested (?export=), when it is in the learner's own list. */
  notice: MyExportItem | undefined;
  downloadNotice: DownloadNotice | null;
}) {
  const downloadHref = (id: string) => `/org/${s}/exports/${id}/download`;
  const pageHref = (p: number) =>
    p > 1 ? `/org/${s}/my-report?page=${p}#evidence-packs` : `/org/${s}/my-report#evidence-packs`;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={orgName} role={role} current="my-report" />

      {/* Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="max-w-2xl min-w-0">
          <p className="text-sm font-medium break-words text-brand-700 dark:text-brand-300">
            Your training record · {orgName}
          </p>
          <h2 className="mt-1 text-2xl font-semibold tracking-tight text-[var(--ui-text)]">
            My report
          </h2>
          <p className="mt-1.5 text-sm text-[var(--ui-text-muted)]">
            A summary of your training in {orgName}, and evidence packs you can download.
            Eligibility is decided with the same rules used to issue certificates.
          </p>
        </div>
        <nav aria-label="Related pages" className="flex flex-wrap gap-2">
          <Link href={`/org/${s}/my-training`} className={linkButton}>
            My training
          </Link>
          <Link href={`/org/${s}/my-progress`} className={linkButton}>
            My progress
          </Link>
          <Link href={`/org/${s}/my-certificates`} className={linkButton}>
            My certificates
          </Link>
        </nav>
      </div>

      {items === null ? (
        <ServiceUnavailable what="Your report and progress figures" />
      ) : (
        <>
          {downloadNotice && <DownloadNoticeBanner notice={downloadNotice} />}
          {notice && <ExportNotice item={notice} downloadHref={downloadHref} />}

          {/* Summary per enrollment */}
          <section aria-labelledby="summary-title" className="flex flex-col gap-4">
            <div>
              <h3 id="summary-title" className="text-lg font-semibold text-[var(--ui-text)]">
                Training summary
              </h3>
              <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
                One summary for each program you are enrolled in.
              </p>
            </div>
            {items.length === 0 ? (
              <div className="ui-card">
                <EmptyState icon="my-report" title="No report yet">
                  You are not enrolled in any program in this organization yet. When a coordinator
                  enrolls you, your progress and certificates will appear here.
                </EmptyState>
              </div>
            ) : (
              items.map((e) => <EnrollmentSummary key={e.enrollmentId} slug={s} item={e} />)
            )}
          </section>

          <EvidencePacks
            slug={s}
            items={items}
            exports={exports}
            downloadHref={downloadHref}
            pageHref={pageHref}
          />
        </>
      )}
    </div>
  );
}

// --------------------------------------------------------------------------- summary

function Bar({ value, label, done }: { value: number; label: string; done: boolean }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--ui-surface-muted)] ring-1 ring-[var(--ui-border)] ring-inset"
    >
      <div
        className={`h-full rounded-full ${done ? "bg-emerald-500" : "bg-brand-600 dark:bg-brand-400"}`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function Metric({
  label,
  children,
  hint,
  extra,
}: {
  label: string;
  children: ReactNode;
  hint?: ReactNode;
  extra?: ReactNode;
}) {
  return (
    <li className="flex min-w-0 flex-col rounded-control border border-[var(--ui-border)] bg-[var(--ui-surface)] px-4 py-3">
      <p className="text-xs text-[var(--ui-text-subtle)]">{label}</p>
      <div className="mt-0.5 text-[var(--ui-text)]">{children}</div>
      {hint && <p className="mt-0.5 text-xs text-[var(--ui-text-subtle)]">{hint}</p>}
      {extra}
    </li>
  );
}

function EnrollmentSummary({ slug: s, item: e }: { slug: string; item: MyReportItem }) {
  const titleId = `summary-${e.enrollmentId}-title`;
  const big = "text-xl font-semibold tabular-nums";
  // Display ratios of the report's own figures (the report decides what is met).
  const reqPct = e.requirementsTotal > 0 ? (e.requirementsMet / e.requirementsTotal) * 100 : null;

  return (
    <article aria-labelledby={titleId} className="ui-card overflow-hidden">
      <header className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h4 id={titleId} className="text-lg font-semibold break-words text-[var(--ui-text)]">
            {e.programName}
          </h4>
          <p className="mt-0.5 text-sm break-words text-[var(--ui-text-muted)]">
            {e.cohortName}
            <span className="tabular-nums">
              {" · "}Enrolled {e.enrolledOn ?? "—"}
              {e.completedOn ? ` · Completed ${e.completedOn}` : ""}
              {e.withdrawnOn ? ` · Withdrawn ${e.withdrawnOn}` : ""}
            </span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <Badge tone={ENROLLMENT_TONE[e.enrollmentStatus] ?? "neutral"} dot>
            Enrollment: {ENROLLMENT_STATUS_LABELS[e.enrollmentStatus] ?? e.enrollmentStatus}
          </Badge>
          <Badge tone={ELIGIBILITY_TONE[e.eligibilityStatus] ?? "neutral"} dot>
            {ELIGIBILITY_LABELS[e.eligibilityStatus] ?? e.eligibilityStatus}
          </Badge>
        </div>
      </header>

      <ul
        aria-label={`Summary for ${e.programName}`}
        className="grid gap-3 border-t border-[var(--ui-border)] bg-[var(--ui-surface-muted)]/40 px-5 py-4 sm:grid-cols-2"
      >
        <Metric
          label="Requirements met"
          hint={e.requirementsTotal === 0 ? "No requirements set" : undefined}
          extra={
            reqPct !== null && (
              <Bar
                value={reqPct}
                label="Requirements met"
                done={e.requirementsMet >= e.requirementsTotal}
              />
            )
          }
        >
          <span className={big}>{e.requirementsMet}</span>
          <span className="text-sm text-[var(--ui-text-subtle)]"> of {e.requirementsTotal}</span>
        </Metric>
        <Metric
          label="Assessments"
          hint={
            e.assessmentsRequired > 0
              ? `${e.assessmentsPassed} of ${e.assessmentsRequired} passed`
              : undefined
          }
        >
          <span className="mt-1 inline-flex">
            <Badge tone={ASSESSMENT_TONE[e.assessmentStatus] ?? "neutral"}>
              {ASSESSMENT_STATUS_LABELS[e.assessmentStatus] ?? e.assessmentStatus}
            </Badge>
          </span>
        </Metric>
      </ul>

      <div className="flex flex-col gap-3 border-t border-[var(--ui-border)] px-5 py-4 text-sm sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="text-xs text-[var(--ui-text-subtle)]">Certificate</span>
          {e.certificateStatus === "none" ? (
            <span className="text-[var(--ui-text-muted)]">No certificate yet</span>
          ) : (
            <>
              <StateBadge state={certificateDisplayState(e.certificateStatus)} />
              {e.certificateNumber && (
                <span className="font-mono text-xs break-all text-[var(--ui-text)]">
                  {e.certificateNumber}
                </span>
              )}
              {e.certificateExpiresOn && e.certificateStatus !== "revoked" && (
                <span className="text-xs text-[var(--ui-text-muted)] tabular-nums">
                  {e.certificateStatus === "expired" ? "Expired" : "Expires"}{" "}
                  {e.certificateExpiresOn}
                </span>
              )}
            </>
          )}
        </div>
        <nav
          aria-label={`More about ${e.programName}`}
          className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 text-xs font-medium"
        >
          <Link href={`/org/${s}/my-progress`} className={textLink}>
            Full progress →
          </Link>
          {e.certificateStatus !== "none" && (
            <Link href={`/org/${s}/my-certificates`} className={textLink}>
              Certificates →
            </Link>
          )}
        </nav>
      </div>
    </article>
  );
}

const textLink =
  "text-brand-700 underline-offset-4 hover:underline dark:text-brand-300 inline-flex min-h-8 items-center";

// --------------------------------------------------------------------------- evidence packs

const PACK_FILES: { name: string; type: string; note: string }[] = [
  { name: "Learner summary", type: "PDF", note: "Progress, assessments, eligibility" },
  { name: "Assessment attempts", type: "CSV", note: "Voided attempts are marked" },
  { name: "Course completions", type: "CSV", note: "Revoked completions are marked" },
  { name: "Certificate", type: "PDF", note: "Only when you have one that is not revoked" },
  { name: "Manifest", type: "JSON", note: "Lists the files and their checksums" },
];

function EvidencePacks({
  slug: s,
  items,
  exports,
  downloadHref,
  pageHref,
}: {
  slug: string;
  items: MyReportItem[];
  exports: ExportPage<MyExportItem> | null;
  downloadHref: (id: string) => string;
  pageHref: (p: number) => string;
}) {
  return (
    <section
      id="evidence-packs"
      aria-labelledby="evidence-packs-title"
      className="flex scroll-mt-24 flex-col gap-4"
    >
      <div>
        <h3 id="evidence-packs-title" className="text-lg font-semibold text-[var(--ui-text)]">
          Evidence packs
        </h3>
        <p className="mt-0.5 max-w-3xl text-sm text-[var(--ui-text-muted)]">
          A ZIP file with your training and credential records for one enrollment. It is created in
          the background and kept for {EXPORT_LIMITS.retentionDays} days. Only you can download it.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-5 lg:items-start">
        {/* Create */}
        <div className="ui-card overflow-hidden lg:col-span-3">
          <div className="border-b border-[var(--ui-border)] px-5 py-4">
            <h4 className="font-semibold text-[var(--ui-text)]">Create an evidence pack</h4>
            <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
              Choose the enrollment. The pack appears in the list below when it is ready.
            </p>
          </div>
          {items.length === 0 ? (
            <p className="px-5 py-4 text-sm text-[var(--ui-text-muted)]">
              You have no enrollments yet.
            </p>
          ) : (
            <ul className="divide-y divide-[var(--ui-border)]">
              {items.map((i) => (
                <li key={i.enrollmentId} className="px-5 py-4">
                  <ActionForm
                    action={createEvidencePackAction.bind(null, s, i.enrollmentId)}
                    submitLabel="Create evidence pack"
                    submitAriaLabel={`Create evidence pack: ${i.programName} - ${i.cohortName}`}
                    variant="brand"
                    feedback="panel"
                    className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:[&>[role=status]]:col-span-2"
                  >
                    <div className="min-w-0 text-sm">
                      <p className="font-medium break-words text-[var(--ui-text)]">
                        {i.programName}
                      </p>
                      <p className="break-words text-[var(--ui-text-muted)]">
                        {i.cohortName} ·{" "}
                        {ENROLLMENT_STATUS_LABELS[i.enrollmentStatus] ?? i.enrollmentStatus}
                      </p>
                    </div>
                  </ActionForm>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Contents */}
        <div className="ui-card overflow-hidden lg:col-span-2">
          <div className="border-b border-[var(--ui-border)] px-5 py-4">
            <h4 className="font-semibold text-[var(--ui-text)]">What is in a pack</h4>
            <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
              The files hold the records available when the pack is created.
            </p>
          </div>
          <ul className="divide-y divide-[var(--ui-border)]">
            {PACK_FILES.map((f) => (
              <li key={f.name} className="flex items-start gap-3 px-5 py-2.5 text-sm">
                <span
                  aria-hidden="true"
                  className="mt-0.5 flex h-6 w-10 shrink-0 items-center justify-center rounded bg-[var(--ui-surface-muted)] text-[0.6rem] font-bold tracking-wide text-brand-700 ring-1 ring-[var(--ui-border)] dark:text-brand-300"
                >
                  {f.type}
                </span>
                <span className="min-w-0">
                  <span className="block text-[var(--ui-text)]">
                    {f.name} <span className="sr-only">({f.type})</span>
                  </span>
                  <span className="block text-xs text-[var(--ui-text-subtle)]">{f.note}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {exports ? (
        <PackHistory page={exports} downloadHref={downloadHref} pageHref={pageHref} />
      ) : (
        <ServiceUnavailable what="Your evidence packs" />
      )}
    </section>
  );
}

function PackHistory({
  page,
  downloadHref,
  pageHref,
}: {
  page: ExportPage<MyExportItem>;
  downloadHref: (id: string) => string;
  pageHref: (p: number) => string;
}) {
  const pending = page.items.some((i) => i.status === "queued" || i.status === "running");
  return (
    <div className="ui-card overflow-hidden">
      <div className="flex flex-col gap-2 border-b border-[var(--ui-border)] px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h4 className="flex items-center gap-2 font-semibold text-[var(--ui-text)]">
            Your packs
            <span className="rounded-full bg-[var(--ui-surface-muted)] px-2 py-0.5 text-xs font-medium text-[var(--ui-text-muted)] tabular-nums ring-1 ring-[var(--ui-border)]">
              {page.total}
            </span>
          </h4>
          <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
            Files are kept for {EXPORT_LIMITS.retentionDays} days after they are ready and can only
            be downloaded by you.
          </p>
        </div>
        {pending && (
          <Link
            href={pageHref(page.page)}
            className="ui-btn ui-btn-secondary min-h-9 shrink-0 self-start px-3 text-sm"
          >
            ↻ Refresh status
          </Link>
        )}
      </div>

      {page.items.length === 0 ? (
        page.page > 1 ? (
          <p className="px-5 py-6 text-sm text-[var(--ui-text-muted)]">
            No packs on this page.{" "}
            <Link href={pageHref(1)} className="font-medium underline underline-offset-4">
              Go to the first page
            </Link>
            .
          </p>
        ) : (
          <EmptyState icon="my-report" title="No evidence packs yet">
            You have not created an evidence pack yet. Use “Create evidence pack” above; it appears
            here once requested.
          </EmptyState>
        )
      ) : (
        <ul className="divide-y divide-[var(--ui-border)]">
          {page.items.map((i) => (
            <PackRow key={i.exportId} item={i} downloadHref={downloadHref} />
          ))}
        </ul>
      )}

      {(page.hasNext || page.page > 1) && (
        <div className="border-t border-[var(--ui-border)] px-5 py-3">
          <Pagination
            page={page.page}
            pageSize={page.pageSize}
            total={page.total}
            hasNext={page.hasNext}
            href={pageHref}
          />
        </div>
      )}
    </div>
  );
}

const when = (d: Date | null) => (d ? formatDateTime(d) : "—");

function PackRow({
  item: i,
  downloadHref,
}: {
  item: MyExportItem;
  downloadHref: (id: string) => string;
}) {
  const status = EXPORT_STATUS[i.status];
  const what = `${REPORT_EXPORT_TYPE_LABELS[i.reportType]} (${i.format.toUpperCase()})`;
  const busy = i.status === "queued" || i.status === "running";

  let outcome: ReactNode;
  if (i.status === "ready" && i.downloadable) {
    outcome = (
      <DownloadPackButton
        href={downloadHref(i.exportId)}
        label={`Download ${i.format.toUpperCase()}`}
      />
    );
  } else {
    let text: string;
    if (i.status === "failed") text = i.failureMessage ?? "The export failed.";
    else if (i.status === "expired") text = "Expired - request a new export.";
    else if (i.status === "queued" && i.nextAttemptAt) {
      text = `Retrying (attempt ${i.attempts + 1} of ${i.maxAttempts}) after ${formatDateTime(i.nextAttemptAt)}`;
    } else if (i.status === "queued") text = "Waiting to start. Refresh this page to check.";
    else if (i.status === "running") text = "Being created. Refresh this page to check.";
    else text = "Not available to you.";
    outcome = (
      <p
        className={`text-sm sm:max-w-64 sm:text-right ${i.status === "failed" ? "text-red-700 dark:text-red-300" : "text-[var(--ui-text-muted)]"}`}
      >
        {text}
      </p>
    );
  }

  return (
    <li className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="flex min-w-0 items-start gap-3">
        <span
          aria-hidden="true"
          className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-[var(--ui-surface-muted)] text-[0.6rem] font-bold tracking-wide text-brand-700 ring-1 ring-[var(--ui-border)] dark:text-brand-300"
        >
          {i.format.toUpperCase()}
        </span>
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2">
            <span className="font-medium break-words text-[var(--ui-text)]">{what}</span>
            <Badge tone={status.tone} dot>
              {busy && (
                <span
                  aria-hidden="true"
                  className="size-2.5 animate-spin rounded-full border border-current border-t-transparent motion-reduce:animate-none"
                />
              )}
              {status.label}
            </Badge>
          </p>
          <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-[var(--ui-text-subtle)] tabular-nums">
            <Meta label="Requested">{when(i.createdAt)}</Meta>
            {i.startedAt && <Meta label="Started">{when(i.startedAt)}</Meta>}
            {i.completedAt && <Meta label="Completed">{when(i.completedAt)}</Meta>}
            {i.expiresAt && (
              <Meta label={i.status === "expired" ? "Expired" : "Expires"}>
                {when(i.expiresAt)}
              </Meta>
            )}
            {i.rowCount !== null && <Meta label="Rows">{i.rowCount.toLocaleString("en-US")}</Meta>}
            {i.sizeBytes !== null && <Meta label="Size">{formatBytes(i.sizeBytes)}</Meta>}
          </dl>
        </div>
      </div>
      <div className="shrink-0 sm:flex sm:justify-end">{outcome}</div>
    </li>
  );
}

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-1">
      <dt>{label}</dt>
      <dd className="text-[var(--ui-text-muted)]">{children}</dd>
    </div>
  );
}
