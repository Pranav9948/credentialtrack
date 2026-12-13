import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { listOrgCohorts, orgCohortFilterSchema } from "@/server/training/cohorts";
import { listPrograms } from "@/server/training/programs";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { CohortsView } from "./cohorts-view";

export const metadata = { title: "Cohorts" };

/** All cohorts of the organization (Stage 8.5). Staff only (cohorts:view). */
export default function CohortsPage({ params, searchParams }: PageProps<"/org/[slug]/cohorts">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton />}>
        <Cohorts params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Cohorts({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.cohorts,
    `/org/${slug}/cohorts`,
  );
  const raw = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
  // From the URL: anything invalid falls back to "all" (the schema never throws here).
  const filter = orgCohortFilterSchema.parse({
    status: one(raw.status),
    programId: one(raw.program),
  });
  const [cohorts, programs] = await Promise.all([
    listOrgCohorts(access, filter),
    listPrograms(access, "all"),
  ]);
  return (
    <CohortsView
      slug={access.org.slug}
      name={access.org.name}
      role={access.role}
      cohorts={cohorts}
      programs={programs}
      filter={filter}
    />
  );
}
