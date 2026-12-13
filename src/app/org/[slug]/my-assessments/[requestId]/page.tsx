import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getMyAssessmentRequest } from "@/server/training/assessment-requests";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { submitAnswersAction } from "../../_training/actions";
import { AnswersForm } from "../../_training/assessment-request-forms";
import { marksText, requestStatusInfo } from "../../_training/assessment-request-format";
import {
  QuestionReview,
  RequestStatusBadge,
  RequestTimeline,
} from "../../_training/assessment-request-ui";
import { Breadcrumb, Panel } from "../../_training/detail-ui";
import { OrgPageSkeleton } from "../../_training/org-skeleton";
import { orNotFound } from "../../_training/ui";

export const metadata = { title: "My assessment" };

/**
 * Stage 13: the learner's OWN assessment (records:view-own). By state: waiting for the
 * questions, the answer form, waiting for marks, or the result (with the certificate link after
 * a pass). The database returns only the caller's own request.
 */
export default function MyAssessmentPage({
  params,
}: PageProps<"/org/[slug]/my-assessments/[requestId]">) {
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading your assessment…" />}>
        <MyAssessment params={params} />
      </Suspense>
    </main>
  );
}

async function MyAssessment({ params }: { params: Promise<{ slug: string; requestId: string }> }) {
  const { slug, requestId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myAssessment,
    `/org/${slug}/my-assessments/${requestId}`,
  );
  const r = await orNotFound(getMyAssessmentRequest(access, requestId));
  const s = access.org.slug;
  const info = requestStatusInfo(r.status, "learner");
  const marks = marksText(r);

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="my-training" />
      <div className="flex flex-col gap-3">
        <Breadcrumb
          items={[{ href: `/org/${s}/my-training`, label: "My training" }]}
          current={`${r.programName} assessment`}
        />
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)]">
            {r.programName} assessment
          </h2>
          <RequestStatusBadge status={r.status} viewer="learner" />
        </div>
        <p className="text-sm text-[var(--ui-text-muted)]">{info.hint}</p>
      </div>

      {r.status === "questions_sent" && (
        <Panel
          id="answers"
          title="Answer the questions"
          description={`${r.questions.length} questions · ${r.totalMarks} marks in total · you need ${r.passMarks} marks to pass. Answer every question, then send your answers.`}
        >
          <div className="px-5 py-5">
            <AnswersForm action={submitAnswersAction.bind(null, s, r.id)} questions={r.questions} />
          </div>
        </Panel>
      )}

      {r.status === "submitted" && (
        <Panel
          id="answers"
          title="Your answers"
          description="Waiting for your trainer to mark them."
        >
          <div className="px-5 py-5">
            <QuestionReview request={r} />
          </div>
        </Panel>
      )}

      {(r.status === "passed" || r.status === "failed") && (
        <Panel id="result" title="Your result" description={marks ?? undefined}>
          <div className="flex flex-col gap-4 px-5 py-5">
            {r.status === "passed" ? (
              <div className="rounded-control border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-100">
                <p className="font-semibold">You passed. You are qualified!</p>
                {r.certificateId ? (
                  <p className="mt-1">
                    Your certificate is ready.{" "}
                    <Link href={`/org/${s}/my-certificates`} className="font-medium underline">
                      Download it from My certificates
                    </Link>
                    .
                  </p>
                ) : (
                  <p className="mt-1">
                    Your certificate will be ready as soon as every requirement of your program is
                    met.
                  </p>
                )}
              </div>
            ) : (
              <div className="rounded-control border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-100">
                <p className="font-semibold">Not passed this time.</p>
                <p className="mt-1">
                  You can ask for a new assessment from{" "}
                  <Link href={`/org/${s}/my-training`} className="font-medium underline">
                    My training
                  </Link>
                  .
                </p>
              </div>
            )}
            {r.feedback && (
              <div className="rounded-control bg-[var(--ui-surface-muted)] px-4 py-3 text-sm">
                <p className="text-xs font-medium text-[var(--ui-text-subtle)]">
                  Feedback from your trainer
                </p>
                <p className="mt-0.5 break-words whitespace-pre-wrap">{r.feedback}</p>
              </div>
            )}
            <QuestionReview request={r} />
          </div>
        </Panel>
      )}

      <Panel id="timeline" title="Timeline">
        <div className="px-5 py-4">
          <RequestTimeline request={r} />
        </div>
      </Panel>
    </div>
  );
}
