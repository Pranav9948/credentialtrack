import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { requestProgressRefresh } from "@/server/realtime/publisher";
import { getCohortProgress } from "@/server/training/progress";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { LiveProgressPanel } from "../../../_training/live-progress-panel";
import { pickSummary } from "../../../_training/live-progress";
import { OrgPageSkeleton } from "../../../_training/org-skeleton";
import { orNotFound } from "../../../_training/ui";
import { CohortProgressView } from "./cohort-progress-view";

export const metadata = { title: "Cohort progress" };

/**
 * Cohort progress (Stage 8.6). Staff only (enrollments:view - assessors included, decision D).
 * Every number comes from getCohortProgress (PostgreSQL + the progress calculator).
 * Progress only - no eligibility or certification decision.
 *
 * Stage 8.10: the summary updates live (LiveProgressPanel, same-origin SSE with the session
 * cookie). It starts from these PostgreSQL numbers and keeps them if live updates fail. The
 * learner rows below stay as loaded (the live snapshot is anonymous).
 *
 * The layout lives in cohort-progress-view.tsx (display only).
 */
export default function CohortProgressPage({
  params,
}: PageProps<"/org/[slug]/cohorts/[cohortId]/progress">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading progress…" />}>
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

  return (
    <CohortProgressView
      slug={s}
      orgName={access.org.name}
      role={access.role}
      progress={p}
      summary={
        <LiveProgressPanel
          streamUrl={`/org/${s}/cohorts/${p.cohort.id}/progress/stream`}
          cohortId={p.cohort.id}
          initial={pickSummary(p.summary)}
          asOf={p.asOf.toISOString()}
        />
      }
    />
  );
}
