import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { getCohortPageData } from "@/server/training/views";
import { ActionForm } from "../../_training/action-form";
import {
  assignTrainerAction,
  removeTrainerAction,
  completeEnrollmentAction,
  enrollLearnerAction,
  setCohortStatusAction,
  updateCohortAction,
  withdrawEnrollmentAction,
} from "../../_training/actions";
import {
  Badge,
  Field,
  Section,
  formatDate,
  inputClass,
  listClass,
  orNotFound,
} from "../../_training/ui";

export const metadata = { title: "Cohort" };

const STATUS_BUTTON: Record<string, string> = {
  active: "Start cohort (active)",
  completed: "Mark completed",
  cancelled: "Cancel cohort",
};

export default function CohortPage({ params }: PageProps<"/org/[slug]/cohorts/[cohortId]">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <CohortDetail params={params} />
      </Suspense>
    </main>
  );
}

async function CohortDetail({ params }: { params: Promise<{ slug: string; cohortId: string }> }) {
  const { slug, cohortId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.cohort,
    `/org/${slug}/cohorts/${cohortId}`,
  );
  const d = await orNotFound(getCohortPageData(access, cohortId));
  const s = access.org.slug;
  const { cohort, program } = d;
  const editable = d.canManageCohort && d.nextStatuses.length > 0;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="programs" />

      <div>
        <Link
          href={`/org/${s}/programs/${program.id}`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← {program.name}
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          {cohort.name} <Badge>{cohort.status}</Badge>
        </h2>
        <p className="text-sm text-zinc-500">
          {cohort.startDate} → {cohort.endDate}
        </p>
        <div className="flex flex-wrap gap-4">
          {/* Everyone who can open this page (cohorts:view = staff) may view progress. */}
          <Link href={`/org/${s}/cohorts/${cohort.id}/progress`} className="text-sm underline">
            Progress →
          </Link>
          {d.canReviewHours && (
            <Link href={`/org/${s}/cohorts/${cohort.id}/hours`} className="text-sm underline">
              Review training hours →
            </Link>
          )}
        </div>
      </div>

      <Section title="Trainers">
        {d.trainers.length === 0 ? (
          <p className="text-sm text-zinc-500">No trainers assigned.</p>
        ) : (
          <ul className={listClass}>
            {d.trainers.map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-4 p-3 text-sm">
                <span>
                  <span className="font-medium">{t.name || "(no name)"}</span>
                  {t.email && <span className="text-zinc-500"> {t.email}</span>}
                </span>
                {d.canManageCohort && (
                  <ActionForm
                    action={removeTrainerAction.bind(null, s, t.id)}
                    submitLabel="Remove"
                    variant="danger"
                    confirmText="Remove this trainer from the cohort?"
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {d.canManageCohort &&
          d.nextStatuses.length > 0 &&
          (d.trainerCandidates.length === 0 ? (
            <p className="text-sm text-zinc-500">
              No assessors available to assign. Trainers must be active members with the assessor
              role.
            </p>
          ) : (
            <ActionForm
              action={assignTrainerAction.bind(null, s, cohort.id)}
              submitLabel="Assign trainer"
              className="flex items-end gap-2"
            >
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">Assessor</span>
                <select name="userId" required className={inputClass}>
                  {d.trainerCandidates.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      {m.name || "(no name)"} {m.email ? `<${m.email}>` : ""}
                    </option>
                  ))}
                </select>
              </label>
            </ActionForm>
          ))}
      </Section>

      <Section title="Enrollments">
        {d.enrollments.length === 0 ? (
          <p className="text-sm text-zinc-500">No learners enrolled yet.</p>
        ) : (
          <ul className={listClass}>
            {d.enrollments.map((e) => (
              <li key={e.id} className="flex flex-wrap items-start justify-between gap-4 p-4">
                <div>
                  <p className="font-medium">
                    <Link
                      href={`/org/${s}/enrollments/${e.id}/progress`}
                      className="hover:underline"
                    >
                      {e.learner ? e.learner.name || "(no name)" : "(former member)"}
                    </Link>{" "}
                    <Badge>{e.status}</Badge>
                  </p>
                  {e.learner?.email && <p className="text-sm text-zinc-500">{e.learner.email}</p>}
                  <p className="text-xs text-zinc-500">
                    Enrolled {formatDate(e.enrolledAt)}
                    {e.completedAt && ` · completed ${formatDate(e.completedAt)}`}
                    {e.withdrawnAt &&
                      ` · withdrawn ${formatDate(e.withdrawnAt)} (${e.withdrawalReason ?? "staff"})`}
                  </p>
                  {e.withdrawalNote && (
                    <p className="text-xs text-zinc-500">Note: {e.withdrawalNote}</p>
                  )}
                </div>
                {d.canEnroll && e.status === "active" && (
                  <div className="flex flex-wrap items-start gap-2">
                    <ActionForm
                      action={completeEnrollmentAction.bind(null, s, e.id)}
                      submitLabel="Complete"
                      variant="subtle"
                      confirmText="Mark this enrollment as completed? This cannot be undone."
                    />
                    <ActionForm
                      action={withdrawEnrollmentAction.bind(null, s, e.id)}
                      submitLabel="Withdraw"
                      variant="danger"
                      confirmText="Withdraw this learner from the cohort? This cannot be undone."
                      className="flex items-start gap-2"
                    >
                      <input
                        name="note"
                        placeholder="Note (optional)"
                        maxLength={500}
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

      {d.canEnroll && (
        <Section title="Enroll a learner">
          {!d.openForEnrollment ? (
            <p className="text-sm text-zinc-500">
              This cohort is not open for new enrollments (it must be planned or active, in an
              active program).
            </p>
          ) : d.candidates.length === 0 ? (
            <p className="text-sm text-zinc-500">
              No learners available. Invite people as learners on the Members page first.
            </p>
          ) : (
            <ActionForm
              action={enrollLearnerAction.bind(null, s, cohort.id)}
              submitLabel="Enroll"
              className="flex items-end gap-2"
            >
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">Learner</span>
                <select name="userId" required className={inputClass}>
                  {d.candidates.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      {m.name || "(no name)"} {m.email ? `<${m.email}>` : ""}
                    </option>
                  ))}
                </select>
              </label>
            </ActionForm>
          )}
        </Section>
      )}

      {editable && (
        <Section title="Manage cohort">
          <ActionForm
            action={updateCohortAction.bind(null, s, cohort.id)}
            submitLabel="Save cohort"
            className="flex max-w-md flex-col gap-3"
          >
            <Field label="Name" name="name" required maxLength={200} defaultValue={cohort.name} />
            <Field
              label="Start date"
              name="startDate"
              type="date"
              required
              defaultValue={cohort.startDate}
            />
            <Field
              label="End date"
              name="endDate"
              type="date"
              required
              defaultValue={cohort.endDate}
            />
          </ActionForm>
          <div className="flex flex-wrap gap-2">
            {d.nextStatuses.map((next) => (
              <ActionForm
                key={next}
                action={setCohortStatusAction.bind(null, s, cohort.id, next)}
                submitLabel={STATUS_BUTTON[next] ?? next}
                variant={next === "cancelled" ? "danger" : "subtle"}
                confirmText={
                  next === "cancelled"
                    ? "Cancel this cohort? Active enrollments will be withdrawn. This cannot be undone."
                    : next === "completed"
                      ? "Mark this cohort as completed? It can no longer be changed."
                      : undefined
                }
              />
            ))}
          </div>
        </Section>
      )}
      {d.canManageCohort && !editable && (
        <p className="text-sm text-zinc-500">
          This cohort is {cohort.status} and can no longer be changed.
        </p>
      )}
    </div>
  );
}
