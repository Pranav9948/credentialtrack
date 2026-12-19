import { REPORT_EXPORT_TYPE_LABELS } from "@/lib/report-exports/model";
import { describeTiming } from "@/lib/report-exports/schedules";
import type { ReportScheduleItem } from "@/server/exports/schedules";
import { ActionForm } from "../../_training/action-form";
import { changeReportScheduleAction } from "../schedule-actions";

/**
 * Scheduled reports (Stage 15.7) on the Exports page: metadata only (report, format, timing,
 * status, next run date in UTC) - never filter values or report data. Owners and admins also
 * see other members' schedules (RLS) and may pause or delete them; resuming needs the schedule's
 * creator to still be allowed to export (checked by the database).
 */
export function ScheduleList({ slug, items }: { slug: string; items: ReportScheduleItem[] }) {
  return (
    <section className="flex flex-col gap-3" aria-labelledby="scheduled-reports">
      <div className="flex flex-col gap-1">
        <h3 id="scheduled-reports" className="text-lg font-semibold text-[var(--ui-text)]">
          Scheduled reports
        </h3>
        <p className="max-w-2xl text-sm text-[var(--ui-text-muted)]">
          Each run creates a normal export for the person who scheduled it. Times are in UTC. To add
          one, open Reports, choose the filters and use &ldquo;Schedule this view&rdquo;.
        </p>
      </div>
      {items.length === 0 ? (
        <p className="ui-card p-4 text-sm text-[var(--ui-text-muted)]">No scheduled reports.</p>
      ) : (
        <ul className="ui-card divide-y divide-[var(--ui-border)]">
          {items.map((item) => (
            <li
              key={item.scheduleId}
              className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex flex-col gap-0.5 text-sm">
                <p className="font-medium text-[var(--ui-text)]">
                  {REPORT_EXPORT_TYPE_LABELS[item.report]} ({item.format.toUpperCase()})
                  {!item.mine && (
                    <span className="ml-2 text-xs font-normal text-[var(--ui-text-subtle)]">
                      created by another member
                    </span>
                  )}
                </p>
                <p className="text-[var(--ui-text-muted)]">
                  {describeTiming(item.frequency, item.runDay)} (UTC)
                  {item.filterCount > 0 &&
                    ` · ${item.filterCount} filter${item.filterCount === 1 ? "" : "s"}`}
                </p>
                <p className="text-xs text-[var(--ui-text-subtle)]">
                  {item.status === "active"
                    ? `Next run: ${item.nextRunOn}`
                    : item.pausedReason === "permission_lost"
                      ? "Paused: the person who created it can no longer export reports."
                      : "Paused."}
                </p>
              </div>
              <div className="flex gap-2">
                {item.status === "active" ? (
                  <ActionForm
                    action={changeReportScheduleAction.bind(null, slug, item.scheduleId, "pause")}
                    submitLabel="Pause"
                    variant="compact"
                    className="flex flex-col"
                  />
                ) : (
                  <ActionForm
                    action={changeReportScheduleAction.bind(null, slug, item.scheduleId, "resume")}
                    submitLabel="Resume"
                    variant="compact"
                    className="flex flex-col"
                  />
                )}
                <ActionForm
                  action={changeReportScheduleAction.bind(null, slug, item.scheduleId, "delete")}
                  submitLabel="Delete"
                  variant="compactDanger"
                  confirmText="Delete this scheduled report? Exports already created are kept."
                  className="flex flex-col"
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
