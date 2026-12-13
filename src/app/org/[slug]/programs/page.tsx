import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { listAssessorOptions, listPrograms } from "@/server/training/programs";
import { listMyTrainerCohorts } from "@/server/training/trainers";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { createProgramAction } from "../_training/actions";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { ProgramsView } from "./programs-view";

export const metadata = { title: "Programs" };

export default function ProgramsPage({ params }: PageProps<"/org/[slug]/programs">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton />}>
        <Programs params={params} />
      </Suspense>
    </main>
  );
}

async function Programs({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.programs,
    `/org/${slug}/programs`,
  );
  const canManage = hasPermission(access.role, "programs:manage");
  const [programs, myCohorts, assessors] = await Promise.all([
    listPrograms(access, "all"),
    listMyTrainerCohorts(access),
    canManage ? listAssessorOptions(access) : Promise.resolve([]),
  ]);

  return (
    <ProgramsView
      slug={access.org.slug}
      name={access.org.name}
      role={access.role}
      programs={programs}
      myCohorts={myCohorts}
      assessors={assessors}
      createAction={canManage ? createProgramAction.bind(null, access.org.slug) : undefined}
    />
  );
}
