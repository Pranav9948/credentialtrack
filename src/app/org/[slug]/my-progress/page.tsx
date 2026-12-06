import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getMyProgress } from "@/server/training/progress";
import { listMyAttempts } from "@/server/training/assessment-attempts";
import { listMyAssessments } from "@/server/training/assessments";
import { listMyCertificates } from "@/server/training/certificates";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import {
  CompletionHistory,
  HoursSummary,
  ProgressBar,
  RequirementChecklist,
} from "../_training/progress-ui";
import { LearnerAssessments } from "../_training/assessment-ui";
import { certificateDownloadHref } from "../_training/certificate-format";
import { CertificateList } from "../_training/certificate-ui";
import { EligibilityPanel } from "../_training/eligibility-ui";
import { Badge, Section, formatDate } from "../_training/ui";

export const metadata = { title: "My progress" };

/**
 * A learner's own progress (Stage 8.6). Learners only (records:view-own); everything shown is
 * the caller's own data (getMyProgress + app.my_progress_requirements). Staff notes on
 * completions are not shown here.
 */
export default function MyProgressPage({ params }: PageProps<"/org/[slug]/my-progress">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading your progress…</p>}>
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
  const mine = await getMyProgress(access);
  // Stage 11.2/11.3: assessments and the learner's own results for each enrollment they may
  // still see (trusted functions - no assessor notes or void reasons).
  const assessmentsByEnrollment = new Map(
    await Promise.all(
      mine.enrollments
        .filter((e) => e.available)
        .map(async (e) => {
          const [assessments, attempts, certificates] = await Promise.all([
            listMyAssessments(access, e.enrollmentId),
            listMyAttempts(access, e.enrollmentId),
            // Stage 11.6: the learner's own certificates (RLS: own enrollment only).
            listMyCertificates(access, e.enrollmentId),
          ]);
          return [e.enrollmentId, { assessments, attempts, certificates }] as const;
        }),
    ),
  );
  const s = access.org.slug;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="my-progress" />
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        Your progress toward each program&apos;s requirements. Only approved hours count; hours
        waiting for review are shown separately. To log hours, go to{" "}
        <Link href={`/org/${s}/my-training`} className="underline">
          My training
        </Link>
        .
      </p>

      {mine.enrollments.length === 0 && (
        <p className="text-sm text-zinc-500">You are not enrolled in any cohort yet.</p>
      )}

      {mine.enrollments.map((e) => (
        <Section
          key={e.enrollmentId}
          title={`${e.program?.name ?? "Program"} — ${e.cohort?.name ?? "Cohort"}`}
        >
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Enrollment <Badge>{e.status}</Badge> · enrolled {formatDate(e.enrolledAt)}
          </p>
          {!e.available ? (
            <p className="text-sm text-zinc-500">
              Progress unavailable: this enrollment belongs to an earlier membership.
            </p>
          ) : (
            <>
              {(assessmentsByEnrollment.get(e.enrollmentId)?.certificates.length ?? 0) > 0 && (
                <div className="flex flex-col gap-2">
                  <h4 className="text-sm font-semibold">Certificate</h4>
                  <CertificateList
                    certificates={assessmentsByEnrollment.get(e.enrollmentId)?.certificates ?? []}
                    // Stage 11.7: the learner's own PDF, unless revoked (checked again on download).
                    downloadHref={(c) => certificateDownloadHref(slug, c, "learner")}
                  />
                </div>
              )}
              <ProgressBar progress={e.progress} />
              <HoursSummary {...e.hours} />
              {/* Stage 11.5: the database's eligibility decision and checklist. */}
              {e.eligibility ? (
                <EligibilityPanel eligibility={e.eligibility} requirements={e.requirements} />
              ) : (
                <RequirementChecklist
                  requirements={e.requirements}
                  progress={e.progress}
                  showHints
                />
              )}
              {e.completions.length > 0 && (
                <details className="text-sm">
                  <summary className="cursor-pointer text-zinc-500">Completion history</summary>
                  <div className="mt-2">
                    <CompletionHistory
                      completions={e.completions}
                      requirements={e.requirements}
                      showNotes={false}
                    />
                  </div>
                </details>
              )}
              <LearnerAssessments
                assessments={assessmentsByEnrollment.get(e.enrollmentId)?.assessments ?? []}
                attempts={assessmentsByEnrollment.get(e.enrollmentId)?.attempts ?? []}
              />
            </>
          )}
        </Section>
      ))}
    </div>
  );
}
