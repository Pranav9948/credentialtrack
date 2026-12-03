import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { HOUR_CATEGORIES } from "@/server/db/schema";
import { reviewQueueQuerySchema } from "@/server/training/hours";
import { listCohortTrainers } from "@/server/training/trainers";
import {
  TRAINING_ACTION_PERMISSIONS,
  TRAINING_PAGE_PERMISSIONS,
} from "@/server/training/ui-permissions";
import { getHoursReviewData } from "@/server/training/views";
import { ActionForm } from "../../../_training/action-form";
import {
  approveHoursAction,
  assignReviewerAction,
  rejectHoursAction,
  revokeApprovalAction,
} from "../../../_training/actions";
import { HOUR_CATEGORY_LABELS, canReviewHours } from "../../../_training/hours-format";
import {
  REVIEW_SORT_OPTIONS,
  REVIEW_STATUS_OPTIONS,
  reviewQueueHref,
} from "../../../_training/review-queue-format";
import {
  Badge,
  Section,
  formatDate,
  formatMinutes,
  inputClass,
  listClass,
  orNotFound,
} from "../../../_training/ui";

export const metadata = { title: "Review hours" };

export default function HoursReviewPage({
  params,
  searchParams,
}: PageProps<"/org/[slug]/cohorts/[cohortId]/hours">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <HoursReview params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function HoursReview({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; cohortId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug, cohortId } = await params;
  // hours:approve - staff only. Learners never reach this page; the service and the database
  // also refuse anyone reviewing their own entries.
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.hoursReview,
    `/org/${slug}/cohorts/${cohortId}/hours`,
  );
  // Stage 10.8: filters and sort from the query string - validated; invalid values fall back to
  // the default view with a message (they never reach the database).
  const raw = await searchParams;
  const parsed = reviewQueueQuerySchema.safeParse({
    status: raw.status,
    category: raw.category,
    assigned: raw.assigned,
    sort: raw.sort,
    dir: raw.dir,
    page: raw.page,
  });
  const d = await orNotFound(
    getHoursReviewData(access, cohortId, parsed.success ? parsed.data : {}),
  );
  const q = d.query;
  // Stage 10.3: assessors review only in cohorts where they are an active trainer (buttons only;
  // the service and the database decide again).
  const trainers = await listCohortTrainers(access, d.cohort.id);
  const isAssignedTrainer =
    access.role === "assessor" && trainers.some((t) => t.userId === access.user.id);
  // Stage 10.4: coordinators and above (re)assign reviewers (the database checks again).
  const canAssign = hasPermission(access.role, TRAINING_ACTION_PERMISSIONS.assignReviewer);
  // Stage 10.5: coordinators and above revoke approvals (the database checks again).
  const canRevoke = hasPermission(access.role, TRAINING_ACTION_PERMISSIONS.revokeApproval);
  const canReview = canReviewHours(access.role, isAssignedTrainer);
  const s = access.org.slug;
  const base = `/org/${s}/cohorts/${d.cohort.id}/hours`;
  const who = (l: { name: string; email: string | null } | null) =>
    l ? `${l.name || "(no name)"}${l.email ? ` <${l.email}>` : ""}` : "(former member)";
  const statusLabel = REVIEW_STATUS_OPTIONS.find((o) => o.value === q.status)?.label ?? "";

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="programs" />

      <div>
        <Link
          href={`/org/${s}/cohorts/${d.cohort.id}`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← {d.program.name} / {d.cohort.name}
        </Link>
        <h2 className="mt-1 text-xl font-semibold">Training hours review</h2>
        <p className="text-sm text-zinc-500">
          Approved: {formatMinutes(d.cohortTotals.approvedMinutes)} · Pending:{" "}
          {formatMinutes(d.cohortTotals.pendingMinutes)}
        </p>
      </div>

      <Section title="Hours">
        <form method="get" className="flex flex-wrap items-end gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="font-medium">Status</span>
            <select name="status" defaultValue={q.status} className={inputClass}>
              {REVIEW_STATUS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-medium">Category</span>
            <select name="category" defaultValue={q.category ?? ""} className={inputClass}>
              <option value="">All categories</option>
              {HOUR_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {HOUR_CATEGORY_LABELS[c]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 py-2">
            <input
              type="checkbox"
              name="assigned"
              value="me"
              defaultChecked={q.assigned === "me"}
            />
            <span>Assigned to me</span>
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-medium">Sort by</span>
            <select name="sort" defaultValue={q.sort} className={inputClass}>
              {REVIEW_SORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-medium">Order</span>
            <select name="dir" defaultValue={q.dir} className={inputClass}>
              <option value="asc">Oldest / A–Z first</option>
              <option value="desc">Newest / Z–A first</option>
            </select>
          </label>
          <button
            type="submit"
            className="rounded-md bg-zinc-900 px-3 py-2 text-white dark:bg-zinc-100 dark:text-zinc-900"
          >
            Apply
          </button>
          <Link href={base} className="py-2 underline">
            Reset
          </Link>
        </form>

        {!parsed.success && (
          <div role="alert" className="text-sm text-red-700">
            <p className="font-medium">
              Some filters were not valid, so the default view is shown:
            </p>
            <ul className="list-disc pl-5">
              {parsed.error.issues.map((i) => (
                <li key={`${i.path.join(".")}:${i.message}`}>{i.message}</li>
              ))}
            </ul>
          </div>
        )}

        <p className="text-sm text-zinc-500">
          {statusLabel}
          {q.category && ` · ${HOUR_CATEGORY_LABELS[q.category]}`}
          {q.assigned === "me" && " · assigned to me"} · page {d.page}. Each entry is approved or
          rejected on its own.
        </p>

        {d.queue.length === 0 ? (
          <p className="text-sm text-zinc-500">
            {q.assigned === "me" ? "Nothing assigned to you here." : "No entries match."}
          </p>
        ) : (
          <ul className={listClass}>
            {d.queue.map((h) => (
              <li key={h.id} className="flex flex-col gap-3 p-4">
                <div>
                  <p className="font-medium">
                    {who(h.learner)} <Badge>{h.status}</Badge>
                  </p>
                  <p className="text-sm">
                    {h.activityDate} · {formatMinutes(h.minutes)} ·{" "}
                    {HOUR_CATEGORY_LABELS[h.category]} · submitted {formatDate(h.submittedAt)}
                  </p>
                  <p className="text-sm whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
                    {h.description}
                  </p>
                  {h.status === "submitted" && (
                    <p className="text-sm text-zinc-500">
                      Reviewer: {h.reviewer ? h.reviewer.name || "(no name)" : "Unassigned"}
                      {h.reviewer?.id === access.user.id && " (you)"}
                    </p>
                  )}
                  {h.reviewedAt && (
                    <p className="text-sm text-zinc-500">Reviewed {formatDate(h.reviewedAt)}</p>
                  )}
                  {h.reviewNote && <p className="text-sm text-zinc-500">Note: {h.reviewNote}</p>}
                  {h.status === "revoked" && (
                    <p className="text-sm text-red-700">
                      Approval revoked {formatDate(h.revokedAt)}: {h.revocationReason}
                    </p>
                  )}
                  {h.status === "withdrawn" && (
                    <p className="text-sm text-zinc-500">
                      Withdrawn by the learner {formatDate(h.withdrawnAt)}
                    </p>
                  )}
                  <Link href={`/org/${s}/hours/${h.id}/history`} className="text-xs underline">
                    History
                  </Link>
                </div>

                {h.status === "submitted" && canAssign && (
                  <ActionForm
                    action={assignReviewerAction.bind(null, s, h.id)}
                    submitLabel="Assign reviewer"
                    variant="subtle"
                    className="flex flex-wrap items-start gap-2"
                  >
                    <select
                      name="reviewerUserId"
                      defaultValue={h.reviewer?.id ?? ""}
                      aria-label="Reviewer"
                      className={inputClass}
                    >
                      <option value="">Unassigned</option>
                      {trainers.map((t) => (
                        <option key={t.userId} value={t.userId}>
                          {t.name || t.email || "Trainer"}
                        </option>
                      ))}
                    </select>
                  </ActionForm>
                )}

                {h.status === "submitted" &&
                  (h.learnerUserId === access.user.id ? (
                    <p className="text-sm text-zinc-500">You cannot review your own hours.</p>
                  ) : !canReview ? (
                    <p className="text-sm text-zinc-500">
                      Only trainers assigned to this cohort (or coordinators and admins) can review
                      these hours.
                    </p>
                  ) : (
                    // Stage 10.8: one decision per entry - no bulk approval or rejection.
                    <div className="flex flex-wrap items-start gap-4">
                      <ActionForm
                        action={approveHoursAction.bind(null, s, h.id)}
                        submitLabel={`Approve ${formatMinutes(h.minutes)}`}
                        lockAfterSuccess
                        className="flex items-start gap-2"
                      >
                        <input
                          name="note"
                          placeholder="Note (optional)"
                          maxLength={1000}
                          aria-label="Approval note (optional)"
                          className={inputClass}
                        />
                      </ActionForm>
                      <ActionForm
                        action={rejectHoursAction.bind(null, s, h.id)}
                        submitLabel="Reject"
                        variant="danger"
                        lockAfterSuccess
                        className="flex items-start gap-2"
                      >
                        <input
                          name="note"
                          placeholder="Reason (required)"
                          maxLength={1000}
                          required
                          aria-label="Reason for rejecting (required)"
                          className={inputClass}
                        />
                      </ActionForm>
                    </div>
                  ))}

                {canRevoke && h.status === "approved" && (
                  <details>
                    <summary className="cursor-pointer text-sm text-zinc-500">
                      Revoke approval
                    </summary>
                    <ActionForm
                      action={revokeApprovalAction.bind(null, s, h.id)}
                      submitLabel="Revoke approval"
                      variant="danger"
                      confirmText="Revoke this approval? These hours will no longer count."
                      lockAfterSuccess
                      className="mt-2 flex items-start gap-2"
                    >
                      <input
                        name="reason"
                        placeholder="Reason (required)"
                        maxLength={1000}
                        required
                        aria-label="Reason for revoking (required)"
                        className={inputClass}
                      />
                    </ActionForm>
                  </details>
                )}
              </li>
            ))}
          </ul>
        )}

        <nav aria-label="Pages" className="flex gap-4 text-sm">
          {d.page > 1 && (
            <Link href={reviewQueueHref(base, q, d.page - 1)} className="underline">
              ← Previous
            </Link>
          )}
          {d.hasNext && (
            <Link href={reviewQueueHref(base, q, d.page + 1)} className="underline">
              Next →
            </Link>
          )}
        </nav>
      </Section>

      <Section title="Totals by learner">
        {d.totals.length === 0 ? (
          <p className="text-sm text-zinc-500">No enrollments.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-zinc-500">
              <tr>
                <th className="py-1">Learner</th>
                <th>Enrollment</th>
                <th>Approved</th>
                <th>Pending</th>
              </tr>
            </thead>
            <tbody>
              {d.totals.map((t) => (
                <tr key={t.enrollmentId} className="border-t border-zinc-200 dark:border-zinc-800">
                  <td className="py-1">{who(t.learner)}</td>
                  <td className="capitalize">{t.status}</td>
                  <td>{formatMinutes(t.approvedMinutes)}</td>
                  <td>{formatMinutes(t.pendingMinutes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </div>
  );
}
