import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { getHoursReviewData } from "@/server/training/views";
import { ActionForm } from "../../../_training/action-form";
import { approveHoursAction, rejectHoursAction } from "../../../_training/actions";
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
}: PageProps<"/org/[slug]/cohorts/[cohortId]/hours">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <HoursReview params={params} />
      </Suspense>
    </main>
  );
}

async function HoursReview({ params }: { params: Promise<{ slug: string; cohortId: string }> }) {
  const { slug, cohortId } = await params;
  // hours:approve - staff only. Learners never reach this page; the service and the database
  // also refuse anyone reviewing their own entries.
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.hoursReview,
    `/org/${slug}/cohorts/${cohortId}/hours`,
  );
  const d = await orNotFound(getHoursReviewData(access, cohortId));
  const s = access.org.slug;
  const who = (l: { name: string; email: string | null } | null) =>
    l ? `${l.name || "(no name)"}${l.email ? ` <${l.email}>` : ""}` : "(former member)";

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

      <Section title={`Waiting for review (${d.queue.length})`}>
        {d.queue.length === 0 ? (
          <p className="text-sm text-zinc-500">Nothing to review.</p>
        ) : (
          <ul className={listClass}>
            {d.queue.map((h) => (
              <li key={h.id} className="flex flex-col gap-3 p-4">
                <div>
                  <p className="font-medium">{who(h.learner)}</p>
                  <p className="text-sm">
                    {h.activityDate} · {formatMinutes(h.minutes)} · submitted{" "}
                    {formatDate(h.submittedAt)}
                  </p>
                  <p className="text-sm whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
                    {h.description}
                  </p>
                </div>
                {h.learnerUserId === access.user.id ? (
                  <p className="text-sm text-zinc-500">You cannot review your own hours.</p>
                ) : (
                  <div className="flex flex-wrap items-start gap-4">
                    <ActionForm
                      action={approveHoursAction.bind(null, s, h.id)}
                      submitLabel="Approve"
                      className="flex items-start gap-2"
                    >
                      <input
                        name="note"
                        placeholder="Note (optional)"
                        maxLength={1000}
                        className={inputClass}
                      />
                    </ActionForm>
                    <ActionForm
                      action={rejectHoursAction.bind(null, s, h.id)}
                      submitLabel="Reject"
                      variant="danger"
                      className="flex items-start gap-2"
                    >
                      <input
                        name="note"
                        placeholder="Reason (required)"
                        maxLength={1000}
                        className={inputClass}
                      />
                    </ActionForm>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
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

      <Section title="Reviewed">
        {d.reviewed.length === 0 ? (
          <p className="text-sm text-zinc-500">No reviewed entries yet.</p>
        ) : (
          <ul className={listClass}>
            {d.reviewed.map((h) => (
              <li key={h.id} className="p-4 text-sm">
                <p>
                  <span className="font-medium">{who(h.learner)}</span> · {h.activityDate} ·{" "}
                  {formatMinutes(h.minutes)} <Badge>{h.status}</Badge>{" "}
                  <span className="text-zinc-500">{formatDate(h.reviewedAt)}</span>
                </p>
                <p className="text-zinc-600 dark:text-zinc-400">{h.description}</p>
                {h.reviewNote && <p className="text-zinc-500">Note: {h.reviewNote}</p>}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
