import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getAssessmentRequest } from "@/server/training/assessment-requests";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { markAnswersAction, sendQuestionsAction } from "../../_training/actions";
import { MarkingForm, QuestionsForm } from "../../_training/assessment-request-forms";
import { marksText, requestStatusInfo } from "../../_training/assessment-request-format";
import {
  QuestionReview,
  RequestStatusBadge,
  RequestTimeline,
} from "../../_training/assessment-request-ui";
import { Breadcrumb, InfoRow, Panel } from "../../_training/detail-ui";
import { OrgPageSkeleton } from "../../_training/org-skeleton";
import { formatDate, orNotFound } from "../../_training/ui";

export const metadata = { title: "Assessment" };

/**
 * Stage 13: one learner's assessment request (staff). Shows the learner's details and, by
 * state: the question writer, the answers to mark, or the marked result. The database checks
 * again that the caller may assess this learner (managers, or the cohort's active trainer).
 */
export default function AssessmentRequestPage({
  params,
}: PageProps<"/org/[slug]/assessment-requests/[requestId]">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading the assessment…" />}>
        <AssessmentRequest params={params} />
      </Suspense>
    </main>
  );
}

async function AssessmentRequest({
  params,
}: {
  params: Promise<{ slug: string; requestId: string }>;
}) {
  const { slug, requestId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.assessmentRequests,
    `/org/${slug}/assessment-requests/${requestId}`,
  );
  const r = await orNotFound(getAssessmentRequest(access, requestId));
  const s = access.org.slug;
  const info = requestStatusInfo(r.status, "staff");
  const marks = marksText(r);

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="assessment-requests" />
      <div className="flex flex-col gap-3">
        <Breadcrumb
          items={[{ href: `/org/${s}/assessment-requests`, label: "Assessments" }]}
          current={r.learner.name}
        />
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)]">
            {r.learner.name}
          </h2>
          <RequestStatusBadge status={r.status} viewer="staff" />
        </div>
        <p className="text-sm text-[var(--ui-text-muted)]">{info.hint}</p>
      </div>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-8">
          {r.status === "requested" && (
            <Panel
              id="questions"
              title="Write the questions"
              description="Give each question its marks and set the passing marks. The learner answers all questions in the app."
            >
              <div className="px-5 py-5">
                <QuestionsForm action={sendQuestionsAction.bind(null, s, r.id)} />
              </div>
            </Panel>
          )}
          {r.status === "questions_sent" && (
            <Panel
              id="questions"
              title="Questions sent"
              count={r.questions.length}
              description={`Total ${r.totalMarks} marks · passing marks ${r.passMarks}. Waiting for the learner's answers.`}
            >
              <div className="px-5 py-5">
                <QuestionReview request={r} showAnswers={false} />
              </div>
            </Panel>
          )}
          {r.status === "submitted" && (
            <Panel
              id="marking"
              title="Mark the answers"
              description={`Give each answer 0 up to the question's marks. Passing marks: ${r.passMarks} of ${r.totalMarks}.`}
            >
              <div className="px-5 py-5">
                <MarkingForm
                  action={markAnswersAction.bind(null, s, r.id)}
                  questions={r.questions}
                  passMarks={r.passMarks ?? 0}
                />
              </div>
            </Panel>
          )}
          {(r.status === "passed" || r.status === "failed") && (
            <Panel id="result" title="Result" description={marks ?? undefined}>
              <div className="flex flex-col gap-4 px-5 py-5">
                {r.feedback && (
                  <div className="rounded-control bg-[var(--ui-surface-muted)] px-4 py-3 text-sm">
                    <p className="text-xs font-medium text-[var(--ui-text-subtle)]">
                      Feedback to the learner
                    </p>
                    <p className="mt-0.5 break-words whitespace-pre-wrap">{r.feedback}</p>
                  </div>
                )}
                {r.status === "passed" && (
                  <p className="text-sm text-[var(--ui-text-muted)]">
                    {r.certificateId
                      ? "The learner's certificate has been issued. They can download it from My certificates."
                      : "No certificate yet: it is issued when every requirement is met (a manager can issue it from the learner's progress page)."}
                  </p>
                )}
                <QuestionReview request={r} />
              </div>
            </Panel>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-8">
          <Panel id="learner" title="Learner">
            <dl className="divide-y divide-[var(--ui-border)] text-sm">
              <InfoRow label="Name">
                <span className="break-words">{r.learner.name}</span>
              </InfoRow>
              <InfoRow label="Email">
                <span className="break-all">{r.learner.email ?? "—"}</span>
              </InfoRow>
              <InfoRow label="Program">
                <span className="break-words">{r.programName}</span>
              </InfoRow>
              <InfoRow label="Cohort">
                <span className="break-words">{r.cohortName}</span>
              </InfoRow>
              <InfoRow label="Enrolled">{formatDate(r.enrollment.enrolledAt)}</InfoRow>
              <InfoRow label="Courses completed">
                <span className="tabular-nums">
                  {r.courses.completed} of {r.courses.required}
                </span>
              </InfoRow>
            </dl>
            <div className="border-t border-[var(--ui-border)] px-5 py-3">
              <Link
                href={`/org/${s}/enrollments/${r.enrollmentId}/progress`}
                className="text-sm font-medium text-brand-700 hover:underline dark:text-brand-300"
              >
                See full progress →
              </Link>
            </div>
          </Panel>
          <Panel id="timeline" title="Timeline">
            <div className="px-5 py-4">
              <RequestTimeline request={r} />
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
