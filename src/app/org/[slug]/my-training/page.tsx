import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { getMyTrainingData } from "@/server/training/views";
import { ActionForm } from "../_training/action-form";
import { editHoursAction, logHoursAction, withdrawHoursAction } from "../_training/actions";
import { Badge, Field, Section, formatDate, formatMinutes, listClass } from "../_training/ui";

export const metadata = { title: "My training" };

export default function MyTrainingPage({ params }: PageProps<"/org/[slug]/my-training">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <MyTraining params={params} />
      </Suspense>
    </main>
  );
}

async function MyTraining({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // records:view-own (learners). Everything shown is the caller's own data (service + RLS).
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myTraining,
    `/org/${slug}/my-training`,
  );
  const items = await getMyTrainingData(access);
  const s = access.org.slug;
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="my-training" />
      <p className="text-sm">
        <Link href={`/org/${s}/my-progress`} className="underline">
          See your progress toward each program&apos;s requirements →
        </Link>
      </p>

      {items.length === 0 && (
        <p className="text-sm text-zinc-500">You are not enrolled in any cohort yet.</p>
      )}

      {items.map((e) => (
        <Section
          key={e.id}
          title={`${e.program?.name ?? "Program"} — ${e.cohort?.name ?? "Cohort"}`}
        >
          <div className="text-sm text-zinc-600 dark:text-zinc-400">
            <p>
              Enrollment <Badge>{e.status}</Badge>
              {e.cohort && (
                <>
                  {" "}
                  · Cohort {e.cohort.startDate} → {e.cohort.endDate}{" "}
                  <Badge>{e.cohort.status}</Badge>
                </>
              )}
            </p>
            <p>
              Enrolled {formatDate(e.enrolledAt)}
              {e.completedAt && ` · completed ${formatDate(e.completedAt)}`}
              {e.withdrawnAt && ` · withdrawn ${formatDate(e.withdrawnAt)}`}
            </p>
            {e.hours && (
              <p className="font-medium text-zinc-900 dark:text-zinc-100">
                Approved: {formatMinutes(e.hours.totals.approvedMinutes)} · Pending:{" "}
                {formatMinutes(e.hours.totals.pendingMinutes)}
              </p>
            )}
          </div>

          {e.canLog && (
            <ActionForm
              action={logHoursAction.bind(null, s, e.id)}
              submitLabel="Log hours"
              className="flex flex-wrap items-end gap-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
            >
              <Field label="Date" name="activityDate" type="date" required defaultValue={today} />
              <Field label="Minutes" name="minutes" type="number" required min={1} max={720} />
              <Field label="What did you do?" name="description" required maxLength={1000} />
            </ActionForm>
          )}

          {e.hours && e.hours.entries.length > 0 && (
            <ul className={listClass}>
              {e.hours.entries.map((h) => (
                <li key={h.id} className="flex flex-col gap-2 p-4 text-sm">
                  <p>
                    {h.activityDate} · {formatMinutes(h.minutes)} <Badge>{h.status}</Badge>
                  </p>
                  <p className="whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
                    {h.description}
                  </p>
                  {h.reviewNote && (
                    <p className={h.status === "rejected" ? "text-red-700" : "text-zinc-500"}>
                      {h.status === "rejected" ? "Rejected: " : "Reviewer note: "}
                      {h.reviewNote}
                    </p>
                  )}
                  {h.status === "submitted" && (
                    <div className="flex flex-wrap items-end gap-3">
                      <ActionForm
                        action={editHoursAction.bind(null, s, h.id)}
                        submitLabel="Save changes"
                        variant="subtle"
                        className="flex flex-wrap items-end gap-3"
                      >
                        <Field
                          label="Date"
                          name="activityDate"
                          type="date"
                          required
                          defaultValue={h.activityDate}
                        />
                        <Field
                          label="Minutes"
                          name="minutes"
                          type="number"
                          required
                          min={1}
                          max={720}
                          defaultValue={h.minutes}
                        />
                        <Field
                          label="Description"
                          name="description"
                          required
                          maxLength={1000}
                          defaultValue={h.description}
                        />
                      </ActionForm>
                      <ActionForm
                        action={withdrawHoursAction.bind(null, s, h.id)}
                        submitLabel="Withdraw"
                        variant="danger"
                        confirmText="Withdraw this entry? It will no longer be reviewed."
                      />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {e.hours === null && (
            <p className="text-sm text-zinc-500">Hours for this enrollment are not available.</p>
          )}
        </Section>
      ))}
    </div>
  );
}
