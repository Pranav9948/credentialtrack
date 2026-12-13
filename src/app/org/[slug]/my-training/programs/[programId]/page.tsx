import { notFound } from "next/navigation";
import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { idParam } from "@/server/training/common";
import { listMyEnrollments } from "@/server/training/enrollments";
import { groupMaterials, listMyCourseMaterials } from "@/server/training/material-progress";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { OrgPageSkeleton } from "../../../_training/org-skeleton";
import { ProgramMaterialsView } from "./program-materials-view";

export const metadata = { title: "Program materials" };

/**
 * Stage 12.11: one program's course materials for the signed-in learner, in course and module
 * order, with their own progress. Same permission as My training (records:view-own); the
 * database returns only materials this learner may open now (app.my_materials).
 */
export default function MyProgramPage({
  params,
}: PageProps<"/org/[slug]/my-training/programs/[programId]">) {
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading your program…" />}>
        <MyProgram params={params} />
      </Suspense>
    </main>
  );
}

async function MyProgram({ params }: { params: Promise<{ slug: string; programId: string }> }) {
  const { slug, programId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myTraining,
    `/org/${slug}/my-training/programs/${programId}`,
  );
  if (!idParam.safeParse(programId).success) notFound();

  const [materials, enrollments] = await Promise.all([
    listMyCourseMaterials(access),
    listMyEnrollments(access),
  ]);
  const program = groupMaterials(materials).find((p) => p.programId === programId) ?? null;
  // Enrollments that still give access to this program's materials.
  const programEnrollments = enrollments.filter(
    (e) => e.program?.id === programId && e.status !== "withdrawn",
  );
  const programName = program?.programName ?? programEnrollments[0]?.program?.name;
  if (!programName) notFound();

  return (
    <ProgramMaterialsView
      slug={access.org.slug}
      orgName={access.org.name}
      role={access.role}
      programName={programName}
      program={program}
      enrollments={programEnrollments}
    />
  );
}
