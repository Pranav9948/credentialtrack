import type { HoursAuditAction, SafeHoursDetails } from "@/server/training/hours-audit";
import { HOUR_CATEGORY_LABELS } from "./hours-format";

/** Stage 10.7: wording for the hours audit history (display only). */

export const STAFF_ACTION_LABELS: Record<HoursAuditAction, string> = {
  "hours.submitted": "Submitted",
  "hours.updated": "Edited by the learner",
  "hours.withdrawn": "Withdrawn by the learner",
  "hours.approved": "Approved",
  "hours.rejected": "Rejected",
  "hours.reviewer_assigned": "Reviewer assigned",
  "hours.approval_revoked": "Approval revoked",
};

/** What the learner sees: their own status history, in plain words. */
export const LEARNER_ACTION_LABELS: Record<
  Exclude<HoursAuditAction, "hours.reviewer_assigned">,
  string
> = {
  "hours.submitted": "You submitted these hours",
  "hours.updated": "You edited this entry",
  "hours.withdrawn": "You withdrew this entry",
  "hours.approved": "Approved",
  "hours.rejected": "Rejected",
  "hours.approval_revoked": "Approval revoked - these hours no longer count",
};

const FIELD_LABELS: Record<string, string> = {
  activityDate: "date",
  minutes: "minutes",
  description: "description",
  category: "category",
};

const name = (id: string | null | undefined, names: Record<string, string>) =>
  id ? names[id] || "(former member)" : "nobody";

/** A short staff summary of an event's details (never free text - there is none). */
export function describeStaffEvent(
  action: HoursAuditAction,
  d: SafeHoursDetails,
  reviewerNames: Record<string, string>,
): string {
  const parts: string[] = [];
  if (action === "hours.reviewer_assigned") {
    if (d.reviewerUserId === null || d.reviewerUserId === undefined) {
      parts.push(`Reviewer cleared (was ${name(d.previousReviewerUserId, reviewerNames)})`);
    } else if (d.previousReviewerUserId) {
      parts.push(
        `Reassigned from ${name(d.previousReviewerUserId, reviewerNames)} to ${name(d.reviewerUserId, reviewerNames)}`,
      );
    } else {
      parts.push(`Assigned to ${name(d.reviewerUserId, reviewerNames)}`);
    }
  } else if (action === "hours.submitted" && d.reviewerUserId) {
    parts.push(`Reviewer chosen: ${name(d.reviewerUserId, reviewerNames)}`);
  }
  if (d.fields && d.fields.length > 0) {
    parts.push(`Changed: ${d.fields.map((f) => FIELD_LABELS[f] ?? f).join(", ")}`);
  }
  if (d.minutes !== undefined) parts.push(`${d.minutes} min`);
  if (d.category) parts.push(HOUR_CATEGORY_LABELS[d.category]);
  if (d.from && d.to) parts.push(`${d.from} → ${d.to}`);
  return parts.join(" · ");
}

/** "2026-12-02 14:05 UTC" - audit times are shown in UTC (the date filters are UTC days too). */
export const formatDateTime = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
