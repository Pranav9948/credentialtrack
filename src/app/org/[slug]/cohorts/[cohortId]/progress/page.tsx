import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { requestProgressRefresh } from "@/server/realtime/publisher";
import { getCohortProgress, type LearnerProgress } from "@/server/training/progress";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { LiveProgressPanel } from "../../../_training/live-progress-panel";
import { pickSummary } from "../../../_training/live-progress";
import { HoursSummary, ProgressBar } from "../../../_training/progress-ui";
import { requirementLabel } from "../../../_training/progress-format";
import { Badge, Section, listClass, orNotFound } from "../../../_training/ui";

export const metadata = { title: "Cohort progress" };

/**
 * Cohort progress (Stage 8.6). Staff only (enrollments:view - assessors included, decision D).
 * Every number comes from getCohortProgress (PostgreSQL + the progress calculator).
 * Progress only - no eligibility or certification decision.
 *
 * Stage 8.10: the summary updates live (LiveProgressPanel, same-origin SSE with the session
 * cookie). It starts from these PostgreSQL numbers and keeps them if live updates fail. The
 * learner rows below stay as loaded (the live snapshot is anonymous).
 */
export default function CohortProgressPage({
  params,
}: PageProps<"/org/[slug]/cohorts/[cohortId]/progress">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading progress…</p>}>
        <CohortProgress params={params} />
      </Suspense>
    </main>
  );
}

async function CohortProgress({ params }: { params: Promise<{ slug: string; cohortId: string }> }) {
  const { slug, cohortId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.cohortProgress,
    `/org/${slug}/cohorts/${cohortId}/progress`,
  );
  const p = await orNotFound(getCohortProgress(access, cohortId));
  // Page-open catch-up (Stage 8.7): publish any unpublished revisions after the response is
  // sent. Never blocks or breaks the page; a no-op while no transport is configured.
  requestProgressRefresh({ user: access.user, org: access.org });
  const s = access.org.slug;
  const active = p.learners.filter((l) => l.status === "active");
  const completed = p.learners.filter((l) => l.status === "completed");
  const withdrawn = p.learners.filter((l) => l.status === "withdrawn");

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="cohorts" />

      <div>
        <Link
          href={`/org/${s}/cohorts/${p.cohort.id}`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← {p.cohort.name}
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          Progress: {p.cohort.name} <Badge>{p.cohort.status}</Badge>
        </h2>
        <p className="text-xs text-zinc-500">
          As of {p.asOf.toISOString().slice(0, 16).replace("T", " ")} UTC · progress only, not a
          credential decision
        </p>
      </div>

      <Section title="Summary">
        <LiveProgressPanel
          streamUrl={`/org/${s}/cohorts/${p.cohort.id}/progress/stream`}
          cohortId={p.cohort.id}
          initial={pickSummary(p.summary)}
          asOf={p.asOf.toISOString()}
        />
        {!p.summary.requirementsConfigured && (
          <p className="text-sm text-zinc-500">
            No requirements configured. Add credential requirements on the{" "}
            <Link href={`/org/${s}/programs/${p.cohort.programId}`} className="underline">
              program page
            </Link>{" "}
            to track progress.
          </p>
        )}
      </Section>

      {p.requirements.length > 0 && (
        <Section title="Requirements">
          <ul className="list-inside list-disc text-sm text-zinc-600 dark:text-zinc-400">
            {p.requirements.map((r) => (
              <li key={r.id}>{requirementLabel(r)}</li>
            ))}
          </ul>
        </Section>
      )}

      <p className="-mb-4 text-xs text-zinc-500">
        Learner rows show the data from when this page loaded. Reload the page for the latest.
      </p>
      <LearnerTable
        title="Active learners"
        learners={active}
        slug={s}
        empty="No active learners in this cohort."
      />
      {completed.length > 0 && <LearnerTable title="Completed" learners={completed} slug={s} />}
      {withdrawn.length > 0 && <LearnerTable title="Withdrawn" learners={withdrawn} slug={s} />}
    </div>
  );
}

function LearnerTable({
  title,
  learners,
  slug,
  empty,
}: {
  title: string;
  learners: LearnerProgress[];
  slug: string;
  empty?: string;
}) {
  return (
    <Section title={`${title} (${learners.length})`}>
      {learners.length === 0 ? (
        <p className="text-sm text-zinc-500">{empty}</p>
      ) : (
        <ul className={listClass}>
          {learners.map((l) => (
            <li
              key={l.enrollmentId}
              className="flex flex-wrap items-center justify-between gap-4 p-3"
            >
              <div>
                <Link
                  href={`/org/${slug}/enrollments/${l.enrollmentId}/progress`}
                  className="font-medium hover:underline"
                >
                  {l.learner ? l.learner.name || "(no name)" : "(former member)"}
                </Link>
                <div className="text-xs text-zinc-500">
                  <HoursSummary {...l.hours} />
                </div>
              </div>
              <ProgressBar progress={l.progress} />
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
