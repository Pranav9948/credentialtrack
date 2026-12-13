import type { AssessmentRequestStatus } from "@/server/db/schema";

/**
 * Stage 13: how a trainer-written assessment request is described on screen. Pure functions
 * (unit tested); the database decides every state change.
 */

export type RequestTone = "success" | "warning" | "neutral" | "brand" | "info" | "danger";

export interface RequestStatusInfo {
  label: string;
  tone: RequestTone;
  /** One short sentence: what happens next, for this viewer. */
  hint: string;
}

const LEARNER: Record<AssessmentRequestStatus, RequestStatusInfo> = {
  requested: {
    label: "Waiting for questions",
    tone: "info",
    hint: "Your assessor has been told. You will get a notification when the questions are ready.",
  },
  questions_sent: {
    label: "Ready to answer",
    tone: "brand",
    hint: "Your questions are ready. Answer every question and send your answers.",
  },
  submitted: {
    label: "Waiting for marks",
    tone: "info",
    hint: "Your answers were sent. Your trainer will mark them.",
  },
  passed: {
    label: "Passed",
    tone: "success",
    hint: "Well done! You passed the assessment.",
  },
  failed: {
    label: "Not passed",
    tone: "warning",
    hint: "You did not reach the passing marks this time. You can ask for a new assessment.",
  },
};

const STAFF: Record<AssessmentRequestStatus, RequestStatusInfo> = {
  requested: {
    label: "New request",
    tone: "brand",
    hint: "Write the questions and send them to the learner.",
  },
  questions_sent: {
    label: "Waiting for answers",
    tone: "info",
    hint: "The questions were sent. You will get a notification when the learner answers.",
  },
  submitted: {
    label: "Ready to mark",
    tone: "warning",
    hint: "The learner sent their answers. Check each answer and give marks.",
  },
  passed: { label: "Passed", tone: "success", hint: "Marked: the learner passed." },
  failed: {
    label: "Not passed",
    tone: "danger",
    hint: "Marked: the learner did not pass. They can ask for a new assessment.",
  },
};

export function requestStatusInfo(
  status: AssessmentRequestStatus,
  viewer: "learner" | "staff",
): RequestStatusInfo {
  return (viewer === "learner" ? LEARNER : STAFF)[status];
}

/** "7 of 10 marks (passing marks: 6)" - or null before marking. */
export function marksText(r: {
  awardedMarks: number | null;
  totalMarks: number | null;
  passMarks: number | null;
}): string | null {
  if (r.awardedMarks === null || r.totalMarks === null) return null;
  const pass = r.passMarks === null ? "" : ` (passing marks: ${r.passMarks})`;
  return `${r.awardedMarks} of ${r.totalMarks} marks${pass}`;
}

/**
 * What a learner's program card shows about the assessment:
 *   - "locked"   not every course is complete yet
 *   - "can_ask"  every course is complete and nothing is open (first time, or after a fail)
 *   - "open"     a request is in progress (see the latest request's status)
 *   - "passed"   passed
 */
export type LearnerAssessmentStep = "locked" | "can_ask" | "open" | "passed";

export function learnerAssessmentStep(state: {
  ready: boolean;
  passed: boolean;
  latest: { status: AssessmentRequestStatus } | null;
}): LearnerAssessmentStep {
  if (state.passed) return "passed";
  const s = state.latest?.status;
  if (s === "requested" || s === "questions_sent" || s === "submitted") return "open";
  return state.ready ? "can_ask" : "locked";
}

/** Sum of the marks given so far in a marking form (blank or invalid entries count as 0). */
export function totalOf(values: readonly (string | number)[]): number {
  return values.reduce<number>((sum, v) => {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isInteger(n) && n > 0 ? sum + n : sum;
  }, 0);
}
