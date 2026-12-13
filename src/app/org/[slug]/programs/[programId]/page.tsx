import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { getProgramPageData } from "@/server/training/views";
import { OrgPageSkeleton } from "../../_training/org-skeleton";
import { orNotFound } from "../../_training/ui";
import { ProgramDetailView } from "./program-detail-view";

export const metadata = { title: "Program" };

export default function ProgramPage({ params }: PageProps<"/org/[slug]/programs/[programId]">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton cards label="Loading program…" />}>
        <ProgramDetail params={params} />
      </Suspense>
    </main>
  );
}

async function ProgramDetail({ params }: { params: Promise<{ slug: string; programId: string }> }) {
  const { slug, programId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.program,
    `/org/${slug}/programs/${programId}`,
  );
  const data = await orNotFound(getProgramPageData(access, programId));

  return (
    <ProgramDetailView
      slug={access.org.slug}
      orgName={access.org.name}
      role={access.role}
      data={data}
    />
  );
}
