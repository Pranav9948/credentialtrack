import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { groupMaterials, listMyCourseMaterials } from "@/server/training/material-progress";
import { listMyEnrollments } from "@/server/training/enrollments";
import { listMyRequestStates } from "@/server/training/assessment-requests";
import { learnerAssessmentStep, marksText } from "../_training/assessment-request-format";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { MyTrainingView, type ProgramAssessment } from "./my-training-view";

export const metadata = { title: "My training" };

export default function MyTrainingPage({ params }: PageProps<"/org/[slug]/my-training">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading your training…" />}>
        <MyTraining params={params} />
      </Suspense>
    </main>
  );
}

async function MyTraining({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // records:view-own (learners). Everything shown is the caller's own data (service + RLS).
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myTraining,
    `/org/${slug}/my-training`,
  );
  // Stage 12.11: only the materials this learner may open now (app.my_materials, which uses
  // app.learner_can_view_material), with their own progress. No links or keys here - "Open"
  // checks access again every time.
  const [enrollments, materials] = await Promise.all([
    listMyEnrollments(access),
    listMyCourseMaterials(access),
  ]);

  // Stage 13: the trainer's assessment of each program (the learner's current enrollments;
  // one per program). Enrollments the learner can no longer read show no assessment.
  const current = enrollments.filter((e) => e.program && e.status !== "withdrawn");
  const states = await listMyRequestStates(
    access,
    current.map((e) => e.id),
  ).catch((error: unknown) => {
    // The page still works without the assessment box, but the problem must be visible in the
    // server log (for example a database migration that was not applied).
    console.error("My training: the assessment status could not be loaded.", error);
    return {} as Awaited<ReturnType<typeof listMyRequestStates>>;
  });
  const assessments: Record<string, ProgramAssessment> = {};
  for (const e of current) {
    const state = states[e.id];
    if (!state || assessments[e.program!.id]) continue;
    assessments[e.program!.id] = {
      enrollmentId: e.id,
      step: learnerAssessmentStep(state),
      latest: state.latest
        ? { id: state.latest.id, status: state.latest.status, marks: marksText(state.latest) }
        : null,
    };
  }

  return (
    <MyTrainingView
      assessments={assessments}
      slug={access.org.slug}
      orgName={access.org.name}
      role={access.role}
      enrollments={enrollments}
      programs={groupMaterials(materials)}
    />
  );
}
