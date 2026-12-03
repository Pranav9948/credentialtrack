import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getEnrollmentProgress } from "@/server/training/progress";
import { listCohortTrainers } from "@/server/training/trainers";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { ActionForm } from "../../../_training/action-form";
import { recordCompletionAction, revokeCompletionAction } from "../../../_training/actions";
import { canRecordCompletions, requirementLabel } from "../../../_training/progress-format";
import {
  CompletionHistory,
  HoursSummary,
  ProgressBar,
  RequirementChecklist,
} from "../../../_training/progress-ui";
import { Badge, Section, orNotFound } from "../../../_training/ui";

export const metadata = { title: "Learner progress" };

/**
 * One learner's progress (Stage 8.6). Staff only (enrollments:view). "Mark complete" / "Revoke"
 * use the Stage 8.3 actions; the buttons only appear for owner/admin/coordinator and ASSIGNED
 * trainers (decision C) on active enrollments - the server checks everything again.
 */
export default function LearnerProgressPage({
  params,
}: PageProps<"/org/[slug]/enrollments/[enrollmentId]/progress">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading progress…</p>}>
        <LearnerProgress params={params} />
      </Suspense>
    </main>
  );
}

async function LearnerProgress({
  params,
}: {
  params: Promise<{ slug: string; enrollmentId: string }>;
}) {
  const { slug, enrollmentId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.learnerProgress,
    `/org/${slug}/enrollments/${enrollmentId}/progress`,
  );
  const p = await orNotFound(getEnrollmentProgress(access, enrollmentId));
  const s = access.org.slug;
  const { enrollment } = p;

  const isAssignedTrainer =
    access.role === "assessor" &&
    (await listCohortTrainers(access, p.cohort.id)).some((t) => t.userId === access.user.id);
  const canRecord =
    enrollment.status === "active" && canRecordCompletions(access.role, isAssignedTrainer);
  // Required courses/modules not met yet: candidates for "Mark complete".
  const open = p.requirements.filter(
    (r) =>
      r.kind !== "min_hours" &&
      !enrollment.progress.items.find((i) => i.requirementId === r.id)?.met,
  );

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="cohorts" />

      <div>
        <Link
          href={`/org/${s}/cohorts/${p.cohort.id}/progress`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← {p.cohort.name} progress
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          {enrollment.learner ? enrollment.learner.name || "(no name)" : "(former member)"}{" "}
          <Badge>{enrollment.status}</Badge>
        </h2>
        {enrollment.learner?.email && (
          <p className="text-sm text-zinc-500">{enrollment.learner.email}</p>
        )}
        <p className="text-xs text-zinc-500">Progress only - not a credential decision.</p>
      </div>

      <Section title="Progress">
        <ProgressBar progress={enrollment.progress} />
        <HoursSummary {...enrollment.hours} />
        <Link
          href={`/org/${s}/enrollments/${enrollment.enrollmentId}/hours`}
          className="text-sm underline"
        >
          Approved hours ledger →
        </Link>
      </Section>

      <Section title="Requirements">
        <RequirementChecklist requirements={p.requirements} progress={enrollment.progress} />
      </Section>

      {canRecord && open.length > 0 && (
        <Section title="Mark as completed">
          <ul className="flex flex-col gap-2">
            {open.map((r) => (
              <li key={r.id}>
                <ActionForm
                  action={recordCompletionAction.bind(null, s, enrollment.enrollmentId)}
                  submitLabel={`Mark complete: ${requirementLabel(r).replace(/^Complete /, "")}`}
                  variant="subtle"
                  className="flex flex-wrap items-center gap-2"
                >
                  <input type="hidden" name="kind" value={r.kind} />
                  {r.kind === "course" ? (
                    <input type="hidden" name="courseId" value={r.course?.id ?? ""} />
                  ) : (
                    <input type="hidden" name="moduleId" value={r.module?.id ?? ""} />
                  )}
                </ActionForm>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {enrollment.status === "active" && !canRecord && access.role === "assessor" && (
        <p className="text-sm text-zinc-500">
          Only assigned trainers of this cohort can record or revoke completions.
        </p>
      )}

      <Section title="Completion history">
        <CompletionHistory
          completions={p.completions}
          requirements={p.requirements}
          showNotes
          actions={
            canRecord
              ? (c) => (
                  <ActionForm
                    action={revokeCompletionAction.bind(null, s, c.id)}
                    submitLabel="Revoke"
                    variant="danger"
                    confirmText="Revoke this completion? It stays in the history."
                  />
                )
              : undefined
          }
        />
      </Section>
    </div>
  );
}
