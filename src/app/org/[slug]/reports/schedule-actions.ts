"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { checkOrgPermission } from "@/server/authz/org-access";
import {
  AUTOMATION_FEATURES_OFF_MESSAGE,
  automationFeaturesEnabled,
} from "@/server/automation/features";
import { AppError } from "@/server/errors";
import {
  SCHEDULE_FORBIDDEN,
  changeReportSchedule,
  createReportSchedule,
} from "@/server/exports/schedules";
import { requestLogger } from "@/server/log/request";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import type { TrainingFormState } from "../_training/actions";

/**
 * Scheduled reports (Stage 15.7). "Schedule this view" on the Reports page binds the
 * organization, the report and the filters on screen; the form gives the format and the timing.
 * Pause / resume / delete on the Exports page bind the schedule id and the action. The
 * organization, the user and the role always come from the session; the service and the
 * database check them again. While AUTOMATION_FEATURES is off, both actions refuse first.
 */

const OFF: TrainingFormState = { status: "error", message: AUTOMATION_FEATURES_OFF_MESSAGE };

const field = (fd: FormData, key: string): string | undefined => {
  const v = fd.get(key);
  return typeof v === "string" ? v : undefined;
};

type Access = Extract<Awaited<ReturnType<typeof checkOrgPermission>>, { status: "ok" }>;

async function staffAccess(
  slug: string,
  returnTo: string,
): Promise<{ access: Access } | { state: TrainingFormState }> {
  const access = await checkOrgPermission(slug, TRAINING_PAGE_PERMISSIONS.reportExports);
  switch (access.status) {
    case "ok":
      return { access };
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    case "not-found":
      return { state: { status: "error", message: "Organization not found." } };
    case "suspended":
      return { state: { status: "error", message: "This organization is suspended." } };
    case "forbidden":
      return { state: { status: "error", message: SCHEDULE_FORBIDDEN } };
  }
}

async function failed(error: unknown, action: string, slug: string): Promise<TrainingFormState> {
  if (error instanceof AppError && error.code !== "INTERNAL") {
    return { status: "error", message: error.message };
  }
  (await requestLogger({ action, slug })).error({ err: error }, "Scheduled report action failed");
  return { status: "error", message: "Something went wrong. Please try again." };
}

export async function scheduleReportAction(
  slug: string,
  report: string,
  query: Record<string, unknown>,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  if (!automationFeaturesEnabled()) return OFF;
  const checked = await staffAccess(slug, `/org/${slug}/reports`);
  if ("state" in checked) return checked.state;
  const { access } = checked;
  const frequency = field(fd, "frequency");
  try {
    await createReportSchedule(
      { user: access.user, org: access.org, role: access.role },
      {
        report,
        format: field(fd, "format"),
        query: query && typeof query === "object" ? query : {},
        frequency,
        runDay: field(fd, frequency === "monthly" ? "monthDay" : "weekday"),
      },
    );
  } catch (error) {
    return failed(error, "scheduleReport", slug);
  }
  refresh();
  return {
    status: "success",
    message: "Scheduled. Each run appears in My exports and you get a notice when it is ready.",
  };
}

export async function changeReportScheduleAction(
  slug: string,
  scheduleId: string,
  action: "pause" | "resume" | "delete",
): Promise<TrainingFormState> {
  if (!automationFeaturesEnabled()) return OFF;
  const checked = await staffAccess(slug, `/org/${slug}/reports/exports`);
  if ("state" in checked) return checked.state;
  const { access } = checked;
  try {
    await changeReportSchedule(
      { user: access.user, org: access.org, role: access.role },
      scheduleId,
      action,
    );
  } catch (error) {
    return failed(error, `reportSchedule.${action}`, slug);
  }
  refresh();
  const done = { pause: "Paused.", resume: "Resumed.", delete: "Deleted." } as const;
  return { status: "success", message: done[action] ?? "Done." };
}
