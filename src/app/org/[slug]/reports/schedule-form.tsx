import { WEEKDAY_NAMES } from "@/lib/report-exports/schedules";
import { ActionForm } from "../_training/action-form";
import { scheduleReportAction } from "./schedule-actions";

const select = "ui-input py-1.5";
const label = "flex flex-col gap-1 text-xs font-medium text-[var(--ui-text-muted)]";

/**
 * "Schedule this view" (Stage 15.7): saves the report and the filters on screen as a weekly or
 * monthly export (UTC). Each run is a normal export as the person who scheduled it; it appears
 * in My exports and an in-app notice says when it is ready. Nothing is e-mailed.
 */
export function ScheduleReportForm({
  slug,
  report,
  query,
}: {
  slug: string;
  report: string;
  query: Record<string, unknown>;
}) {
  return (
    <details className="group text-sm">
      <summary className="cursor-pointer font-medium text-brand-700 hover:underline dark:text-brand-300">
        Schedule this view
      </summary>
      <ActionForm
        action={scheduleReportAction.bind(null, slug, report, query)}
        submitLabel="Save schedule"
        variant="brandSecondary"
        feedback="panel"
        className="mt-3 flex flex-col gap-3"
      >
        <div className="grid grid-cols-2 gap-2">
          <label className={label}>
            Format
            <select name="format" defaultValue="csv" className={select}>
              <option value="csv">CSV</option>
              <option value="pdf">PDF</option>
            </select>
          </label>
          <label className={label}>
            Repeat
            <select name="frequency" defaultValue="weekly" className={select}>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </select>
          </label>
          <label className={label}>
            Weekday (weekly)
            <select name="weekday" defaultValue="1" className={select}>
              {WEEKDAY_NAMES.map((name, i) => (
                <option key={name} value={i + 1}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className={label}>
            Day of month (monthly)
            <select name="monthDay" defaultValue="1" className={select}>
              {Array.from({ length: 28 }, (_, i) => (
                <option key={i + 1} value={i + 1}>
                  {i + 1}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-xs text-[var(--ui-text-subtle)]">
          Runs on the chosen day (UTC) with the filters shown now. The file appears in My exports
          and only you can download it.
        </p>
      </ActionForm>
    </details>
  );
}
