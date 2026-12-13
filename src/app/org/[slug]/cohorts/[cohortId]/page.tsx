import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { getCohortPageData } from "@/server/training/views";
import { OrgPageSkeleton } from "../../_training/org-skeleton";
import { orNotFound } from "../../_training/ui";
import { CohortDetailView } from "./cohort-detail-view";

export const metadata = { title: "Cohort" };

export default function CohortPage({ params }: PageProps<"/org/[slug]/cohorts/[cohortId]">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton cards label="Loading cohort…" />}>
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
  const data = await orNotFound(getCohortPageData(access, cohortId));

  return (
    <CohortDetailView
      slug={access.org.slug}
      orgName={access.org.name}
      role={access.role}
      data={data}
    />
  );
}
