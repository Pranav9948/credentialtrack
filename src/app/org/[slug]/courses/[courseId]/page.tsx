import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { listCourseMaterials } from "@/server/training/materials";
import { getCoursePageData } from "@/server/training/views";
import { OrgPageSkeleton } from "../../_training/org-skeleton";
import { orNotFound } from "../../_training/ui";
import { CourseDetailView } from "./course-detail-view";

export const metadata = { title: "Course" };

export default function CoursePage({ params }: PageProps<"/org/[slug]/courses/[courseId]">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton cards label="Loading course…" />}>
        <CourseDetail params={params} />
      </Suspense>
    </main>
  );
}

async function CourseDetail({ params }: { params: Promise<{ slug: string; courseId: string }> }) {
  const { slug, courseId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.course,
    `/org/${slug}/courses/${courseId}`,
  );
  const data = await orNotFound(getCoursePageData(access, courseId));
  // Stage 9.6: never a storage key or a link; "Open" goes through the checked open route.
  const materials = await listCourseMaterials(access, data.course.id);

  return (
    <CourseDetailView
      slug={access.org.slug}
      orgName={access.org.name}
      role={access.role}
      data={data}
      materials={materials}
    />
  );
}
