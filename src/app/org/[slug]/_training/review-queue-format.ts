import type { ReviewQueueQuery, ReviewQueueSort } from "@/server/training/hours";

/** Stage 10.8: review queue filter and sort wording, and query-string building (display only). */

export const REVIEW_STATUS_OPTIONS: { value: ReviewQueueQuery["status"]; label: string }[] = [
  { value: "submitted", label: "Waiting for review" },
  { value: "approved", label: "Approved" },
  { value: "rejected", label: "Rejected" },
  { value: "revoked", label: "Approval revoked" },
  { value: "withdrawn", label: "Withdrawn" },
  { value: "all", label: "All statuses" },
];

export const REVIEW_SORT_OPTIONS: { value: ReviewQueueSort; label: string }[] = [
  { value: "submitted", label: "Submission date" },
  { value: "activity", label: "Activity date" },
  { value: "status", label: "Status" },
  { value: "category", label: "Category" },
  { value: "reviewer", label: "Assigned reviewer" },
];

/** The query string for a review-queue view (defaults left out, so URLs stay short). */
export function reviewQueueHref(
  base: string,
  // The page never sends pageSize (it always uses the default), so links do not carry it.
  q: Pick<ReviewQueueQuery, "status" | "category" | "assigned" | "sort" | "dir" | "page">,
  page = q.page,
): string {
  const p = new URLSearchParams();
  if (q.status !== "submitted") p.set("status", q.status);
  if (q.category) p.set("category", q.category);
  if (q.assigned) p.set("assigned", q.assigned);
  if (q.sort !== "submitted") p.set("sort", q.sort);
  if (q.dir !== "asc") p.set("dir", q.dir);
  if (page > 1) p.set("page", String(page));
  const qs = p.toString();
  return qs ? `${base}?${qs}` : base;
}
