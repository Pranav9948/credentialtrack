import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getMyProgress } from "@/server/training/progress";
import { listMyRequestStates } from "@/server/training/assessment-requests";
import { listMyCertificates } from "@/server/training/certificates";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { groupMaterials, listMyCourseMaterials } from "@/server/training/material-progress";
import { MyProgressView, type EnrollmentExtras } from "./my-progress-view";

export const metadata = { title: "My progress" };

/**
 * A learner's own progress (Stage 8.6). Learners only (records:view-own); everything shown is
 * the caller's own data (getMyProgress + app.my_progress_requirements). Staff notes on
 * completions are not shown here.
 */
export default function MyProgressPage({ params }: PageProps<"/org/[slug]/my-progress">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading your progress…" />}>
        <MyProgress params={params} />
      </Suspense>
    </main>
  );
}

async function MyProgress({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myProgress,
    `/org/${slug}/my-progress`,
  );
  const [mine, materials] = await Promise.all([
    getMyProgress(access),
    listMyCourseMaterials(access),
  ]);
  // The same course-material progress as My training, per program (one number on both pages).
  const learning = Object.fromEntries(
    groupMaterials(materials).map((g) => [g.programId, g.progress]),
  );
  // Stage 13: the trainer's assessment and the learner's own certificates for each enrollment
  // they may still see (RLS: own rows only).
  const available = mine.enrollments.filter((e) => e.available);
  const states = await listMyRequestStates(
    access,
    available.map((e) => e.enrollmentId),
  );
  const extras: Record<string, EnrollmentExtras> = Object.fromEntries(
    await Promise.all(
      available.map(async (e) => {
        // Stage 11.6: the learner's own certificates (RLS: own enrollment only).
        const certificates = await listMyCertificates(access, e.enrollmentId);
        return [e.enrollmentId, { request: states[e.enrollmentId] ?? null, certificates }] as const;
      }),
    ),
  );

  return (
    <MyProgressView
      slug={access.org.slug}
      orgName={access.org.name}
      role={access.role}
      progress={mine}
      extras={extras}
      learning={learning}
    />
  );
}
