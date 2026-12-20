import Link from "next/link";
import { automationFeaturesEnabled } from "@/server/automation/features";
import { ActionForm } from "../_training/action-form";
import { exportReportCsvAction, exportReportPdfAction } from "./export-actions";
import { ScheduleReportForm } from "./schedule-form";

/**
 * Export toolbar of the Reports page: exports the selected report with the filters currently on
 * screen (Stage 12.5 / 12.7). The Server Actions check reports:view again and redirect to
 * "My exports"; only the requester can download the file. Stage 15.7: "Schedule this view" saves
 * the same report and filters as a weekly or monthly export (only while AUTOMATION_FEATURES is on).
 */
export function ReportExportBar({
  slug: s,
  exportable,
}: {
  slug: string;
  /** null while the reports cannot be loaded (no export offered). */
  exportable: { report: string; query: Record<string, unknown> } | null;
}) {
  return (
    <div className="ui-card flex flex-col gap-3 p-4 sm:min-w-[22rem]">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-semibold text-[var(--ui-text)]">Export this view</p>
        <Link
          href={`/org/${s}/reports/exports`}
          className="inline-flex min-h-9 items-center gap-1 rounded-control text-sm font-medium text-brand-700 hover:underline dark:text-brand-300"
        >
          My exports <span aria-hidden="true">→</span>
        </Link>
      </div>
      {exportable ? (
        <>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
            <ActionForm
              action={exportReportCsvAction.bind(null, s, exportable.report, exportable.query)}
              submitLabel="Export CSV"
              variant="brandSecondary"
              feedback="panel"
              className="flex flex-col gap-2"
            />
            <ActionForm
              action={exportReportPdfAction.bind(null, s, exportable.report, exportable.query)}
              submitLabel="Export PDF"
              variant="brandSecondary"
              feedback="panel"
              className="flex flex-col gap-2"
            />
          </div>
          {automationFeaturesEnabled() && (
            <ScheduleReportForm slug={s} report={exportable.report} query={exportable.query} />
          )}
        </>
      ) : (
        <p className="text-sm text-[var(--ui-text-muted)]">
          Exports are unavailable while reports cannot be loaded.
        </p>
      )}
      <p className="text-xs text-[var(--ui-text-subtle)]">
        Files are created in the background and only you can download them.
      </p>
    </div>
  );
}
