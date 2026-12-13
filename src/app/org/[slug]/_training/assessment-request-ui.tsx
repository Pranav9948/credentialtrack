import Link from "next/link";
import { Badge } from "@/components/badges";
import type {
  AssessmentRequestDetail,
  AssessmentRequestSummary,
} from "@/server/training/assessment-requests";
import { EmptyState } from "./detail-ui";
import { marksText, requestStatusInfo } from "./assessment-request-format";
import { formatDate } from "./ui";

/**
 * Stage 13: display pieces for trainer-written assessments (no data loading, no actions).
 */

export function RequestStatusBadge({
  status,
  viewer,
}: {
  status: AssessmentRequestSummary["status"];
  viewer: "learner" | "staff";
}) {
  const info = requestStatusInfo(status, viewer);
  return (
    <Badge tone={info.tone} dot>
      {info.label}
    </Badge>
  );
}

/** Staff list of requests; each row opens the request. */
export function RequestList({
  slug,
  requests,
  showLearner = true,
  empty,
}: {
  slug: string;
  requests: AssessmentRequestSummary[];
  showLearner?: boolean;
  empty: string;
}) {
  if (requests.length === 0) {
    return (
      <EmptyState icon="certificates" title="No assessments here">
        {empty}
      </EmptyState>
    );
  }
  return (
    <ul className="divide-y divide-[var(--ui-border)]">
      {requests.map((r) => {
        const marks = marksText(r);
        return (
          <li key={r.id}>
            <Link
              href={`/org/${slug}/assessment-requests/${r.id}`}
              className="flex flex-col gap-1.5 px-5 py-3.5 hover:bg-[var(--ui-surface-muted)] sm:flex-row sm:items-center sm:justify-between sm:gap-4"
            >
              <span className="min-w-0">
                <span className="block font-medium break-words text-[var(--ui-text)]">
                  {showLearner ? r.learner.name : r.programName}
                </span>
                <span className="block text-sm break-words text-[var(--ui-text-muted)]">
                  {showLearner ? `${r.programName} · ${r.cohortName}` : r.cohortName} · asked{" "}
                  {formatDate(r.requestedAt)}
                  {marks && ` · ${marks}`}
                </span>
              </span>
              <RequestStatusBadge status={r.status} viewer="staff" />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** Questions with the answers and marks (read only). */
export function QuestionReview({
  request,
  showAnswers = true,
}: {
  request: AssessmentRequestDetail;
  showAnswers?: boolean;
}) {
  return (
    <ol className="flex flex-col gap-4">
      {request.questions.map((q) => (
        <li key={q.id} className="ui-card flex flex-col gap-2 px-4 py-3.5">
          <div className="flex items-start justify-between gap-3">
            <p className="font-medium break-words whitespace-pre-wrap text-[var(--ui-text)]">
              <span className="text-[var(--ui-text-subtle)]">{q.position}. </span>
              {q.question}
            </p>
            <span className="shrink-0 text-sm text-[var(--ui-text-muted)] tabular-nums">
              {q.awardedMarks === null ? `${q.marks} marks` : `${q.awardedMarks} / ${q.marks}`}
            </span>
          </div>
          {showAnswers && (
            <div className="rounded-control bg-[var(--ui-surface-muted)] px-3 py-2 text-sm">
              <p className="text-xs font-medium text-[var(--ui-text-subtle)]">Answer</p>
              <p className="mt-0.5 break-words whitespace-pre-wrap text-[var(--ui-text)]">
                {q.answer ?? <span className="italic">Not answered yet</span>}
              </p>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

/** The timeline of one request (asked, questions sent, answered, marked). */
export function RequestTimeline({ request }: { request: AssessmentRequestDetail }) {
  const steps: [string, Date | null, string | null][] = [
    ["Asked for an assessment", request.requestedAt, null],
    ["Questions sent", request.questionsSentAt, request.sentByName],
    ["Answers sent", request.submittedAt, null],
    ["Marked", request.markedAt, request.markedByName],
  ];
  return (
    <ol className="flex flex-col gap-2 text-sm">
      {steps.map(([label, at, by]) => (
        <li key={label} className="flex items-center justify-between gap-3">
          <span className={at ? "text-[var(--ui-text)]" : "text-[var(--ui-text-subtle)]"}>
            <span aria-hidden="true">{at ? "✓ " : "○ "}</span>
            {label}
            {by && <span className="text-[var(--ui-text-muted)]"> · {by}</span>}
          </span>
          <span className="text-[var(--ui-text-muted)] tabular-nums">
            {at ? formatDate(at) : "—"}
          </span>
        </li>
      ))}
    </ol>
  );
}
