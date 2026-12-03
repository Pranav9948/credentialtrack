import type { HourCategory } from "@/server/db/schema";

/** Stage 10.2: display labels for hour categories (shared by server and client components). */
export const HOUR_CATEGORY_LABELS: Record<HourCategory, string> = {
  classroom: "Classroom",
  practical: "Practical / on-the-job",
  online: "Online / self-study",
  supervised_placement: "Supervised placement",
  other: "Other",
};

/** In display order, for pickers. */
export const HOUR_CATEGORY_OPTIONS = (Object.keys(HOUR_CATEGORY_LABELS) as HourCategory[]).map(
  (value) => ({ value, label: HOUR_CATEGORY_LABELS[value] }),
);

/**
 * Stage 10.3: show Approve / Reject? Owner, admin and coordinator: always; assessors only in
 * cohorts where they are an active trainer. Buttons only - the service and the database
 * (app.can_review_hours, app.hours_review, the guard) decide again on every request.
 */
export function canReviewHours(role: string, isAssignedTrainer: boolean): boolean {
  if (role === "owner" || role === "admin" || role === "coordinator") return true;
  return role === "assessor" && isAssignedTrainer;
}
