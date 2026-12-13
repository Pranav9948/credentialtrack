import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import {
  REQUEST_FILTERS,
  listAssessmentRequests,
  type RequestFilter,
} from "@/server/training/assessment-requests";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { RequestList } from "../_training/assessment-request-ui";
import { Panel } from "../_training/detail-ui";
import { OrgPageSkeleton } from "../_training/org-skeleton";

export const metadata = { title: "Assessments" };

const TABS: Record<RequestFilter, { label: string; empty: string }> = {
  to_do: {
    label: "To do",
    empty: "Nothing to do. New requests and answers to mark will appear here.",
  },
  waiting: { label: "Waiting for answers", empty: "No learner is answering questions right now." },
  done: { label: "Marked", empty: "No assessments have been marked yet." },
  all: { label: "All", empty: "No learner has asked for an assessment yet." },
};

/**
 * Stage 13: trainer-written assessments - the staff list (assessments:conduct). The database
 * shows managers every request of the organization and assessors only the cohorts they
 * actively train.
 */
export default function AssessmentRequestsPage({
  params,
  searchParams,
}: PageProps<"/org/[slug]/assessment-requests">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading assessments…" />}>
        <AssessmentRequests params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function AssessmentRequests({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.assessmentRequests,
    `/org/${slug}/assessment-requests`,
  );
  const show = (await searchParams).show;
  const filter: RequestFilter = (REQUEST_FILTERS as readonly string[]).includes(String(show))
    ? (show as RequestFilter)
    : "to_do";
  const requests = await listAssessmentRequests(access, filter);
  const s = access.org.slug;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="assessment-requests" />
      <div className="max-w-2xl">
        <h2 className="text-2xl font-semibold tracking-tight text-[var(--ui-text)]">Assessments</h2>
        <p className="mt-1.5 text-sm text-[var(--ui-text-muted)]">
          When a learner finishes every course they ask for an assessment. Write their questions,
          then mark their answers. A pass gives them their certificate automatically.
          {access.role === "assessor" && " You see the learners of the cohorts you train."}
        </p>
      </div>
      <nav aria-label="Filter assessments" className="flex flex-wrap gap-2">
        {REQUEST_FILTERS.map((f) => (
          <Link
            key={f}
            href={`/org/${s}/assessment-requests${f === "to_do" ? "" : `?show=${f}`}`}
            aria-current={f === filter ? "page" : undefined}
            className={`ui-btn min-h-9 px-3 text-sm ${f === filter ? "ui-btn-primary" : "ui-btn-secondary"}`}
          >
            {TABS[f].label}
          </Link>
        ))}
      </nav>
      <Panel id="requests" title={TABS[filter].label} count={requests.length}>
        <RequestList slug={s} requests={requests} empty={TABS[filter].empty} />
      </Panel>
    </div>
  );
}
