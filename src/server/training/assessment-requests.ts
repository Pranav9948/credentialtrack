import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  MAX_ANSWER_LENGTH,
  MAX_FEEDBACK_LENGTH,
  MAX_QUESTION_LENGTH,
  MAX_QUESTION_MARKS,
  MAX_REQUEST_QUESTIONS,
  type AssessmentRequestStatus,
} from "@/server/db/schema";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  databaseError,
  fromDatabaseError,
  toAppError,
} from "@/server/errors";
import { dbContext, idParam, type OrgActor } from "./common";

/**
 * Trainer-written assessments (Stage 13, drizzle/0045 + 0046).
 *
 *   learner  asks for an assessment once every required course is complete
 *   trainer  writes the questions (marks per question) + passing marks and sends them
 *   learner  answers every question and sends the answers
 *   trainer  gives each answer 0..its marks -> passed / failed; on a pass the certificate is
 *            issued automatically (when the learner is eligible)
 *
 * PostgreSQL decides and records everything (app.assessment_request_* functions): who may act,
 * the state changes, the totals, the audit events, the notifications and the certificate. This
 * module validates input early (clear messages), calls the functions and reads rows through RLS
 * (learners: only their own; assessors: cohorts they actively train; managers: all).
 */

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

export interface RequestQuestion {
  id: string;
  position: number;
  question: string;
  marks: number;
  answer: string | null;
  awardedMarks: number | null;
}

export interface AssessmentRequestSummary {
  id: string;
  status: AssessmentRequestStatus;
  enrollmentId: string;
  programId: string;
  programName: string;
  cohortName: string;
  learner: { id: string; name: string; email: string | null };
  requestedAt: Date;
  questionsSentAt: Date | null;
  submittedAt: Date | null;
  markedAt: Date | null;
  totalMarks: number | null;
  passMarks: number | null;
  awardedMarks: number | null;
}

export interface AssessmentRequestDetail extends AssessmentRequestSummary {
  feedback: string | null;
  questions: RequestQuestion[];
  sentByName: string | null;
  markedByName: string | null;
  enrollment: { status: string; enrolledAt: Date; cohortId: string };
  /** Required courses completed / required (active course requirements of the program). */
  courses: { completed: number; required: number };
  /** The enrollment's valid certificate, if any (for the learner's download link). */
  certificateId: string | null;
}

/** The latest request of each of the learner's enrollments (My training, My progress). */
export interface MyRequestState {
  enrollmentId: string;
  /** Every required course complete: the learner may ask (when nothing is open or passed). */
  ready: boolean;
  latest: AssessmentRequestSummary | null;
  passed: boolean;
}

// ------------------------------------------------------------------------- validation

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const longText = (max: number, label: string) =>
  z
    .string({ message: `Please write the ${label}.` })
    .trim()
    .min(1, { message: `Please write the ${label}.` })
    .max(max, { message: `The ${label} must be ${max} characters or fewer.` })
    .refine((v) => !CONTROL.test(v), { message: `The ${label} contains invalid characters.` });

const wholeMarks = (min: number, max: number) =>
  z
    .number({ message: "Marks must be a whole number." })
    .int({ message: "Marks must be a whole number." })
    .min(min, { message: `Marks must be at least ${min}.` })
    .max(max, { message: `Marks must be at most ${max}.` });

export const questionsSchema = z
  .object({
    questions: z
      .array(
        z.object({
          question: longText(MAX_QUESTION_LENGTH, "question"),
          marks: wholeMarks(1, MAX_QUESTION_MARKS),
        }),
      )
      .min(1, { message: "Add at least one question." })
      .max(MAX_REQUEST_QUESTIONS, {
        message: `You can add at most ${MAX_REQUEST_QUESTIONS} questions.`,
      }),
    passMarks: z
      .number({ message: "Passing marks must be a whole number." })
      .int({ message: "Passing marks must be a whole number." })
      .min(1, { message: "Passing marks must be at least 1." }),
  })
  .refine((v) => v.passMarks <= v.questions.reduce((sum, q) => sum + q.marks, 0), {
    message: "Passing marks cannot be more than the total marks.",
    path: ["passMarks"],
  });
export type QuestionsInput = z.infer<typeof questionsSchema>;

export const answersSchema = z
  .array(z.object({ id: idParam, answer: longText(MAX_ANSWER_LENGTH, "answer") }))
  .min(1, { message: "Answer every question." });
export type AnswersInput = z.infer<typeof answersSchema>;

export const marksSchema = z.object({
  marks: z
    .array(z.object({ id: idParam, marks: wholeMarks(0, MAX_QUESTION_MARKS) }))
    .min(1, { message: "Give marks for every answer." }),
  feedback: z
    .string()
    .trim()
    .max(MAX_FEEDBACK_LENGTH, {
      message: `Feedback must be ${MAX_FEEDBACK_LENGTH} characters or fewer.`,
    })
    .refine((v) => !CONTROL.test(v), { message: "Feedback contains invalid characters." })
    .transform((v) => (v === "" ? null : v))
    .nullable(),
});
export type MarksInput = z.infer<typeof marksSchema>;

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? "Please check the form.");
  }
  return parsed.data;
}

// --------------------------------------------------------------------------- errors

/** Messages raised by the 0046 functions that are safe to show as they are. */
const SAFE: Readonly<Record<string, string>> = {
  "Only the learner can ask for their assessment": "Only the learner can ask for their assessment.",
  "You cannot assess yourself": "You cannot assess yourself.",
  "Finish all your courses before asking for an assessment":
    "Finish all your courses before asking for an assessment.",
  "You have already passed this assessment": "You have already passed this assessment.",
  "Withdrawn enrollments cannot ask for an assessment":
    "This enrollment was withdrawn, so you cannot ask for an assessment.",
  "The questions for this request were already sent":
    "The questions for this request were already sent.",
  "These answers cannot be sent now":
    "These answers cannot be sent now. They may have been sent already.",
  "This assessment cannot be marked now":
    "This assessment cannot be marked now. It may have been marked already.",
  "Add between 1 and 50 questions": "Add between 1 and 50 questions.",
  "Answer every question": "Answer every question.",
  "Every answer must be 1 to 5000 characters": "Every answer must be 1 to 5000 characters.",
  "Give marks for every answer": "Give marks for every answer.",
  "Give whole marks for every answer": "Give whole marks for every answer.",
  "Marks for an answer cannot be more than the question is worth":
    "Marks for an answer cannot be more than the question is worth.",
  "Feedback must be at most 2000 characters": "Feedback must be at most 2000 characters.",
};

/** Any failure of a workflow call -> an AppError with a safe message (exported for tests). */
export function requestErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const db = databaseError(error);
  if (db) {
    const safe = db.rawMessage ? SAFE[db.rawMessage] : undefined;
    if (db.code === "P0002") {
      return new NotFoundError("Assessment request not found.", { cause: error });
    }
    if (db.code === "23505" && db.constraint === "assessment_requests_open_key") {
      return new ConflictError(
        "You have already asked for an assessment. Your trainer will send you the questions.",
        { cause: error },
      );
    }
    if (db.code === "42501" && safe) return new ForbiddenError(safe, { cause: error });
    if ((db.code === "23514" || db.code === "22023") && safe) {
      return new ValidationError(safe, { cause: error });
    }
    if (db.code === "22023") {
      return new ValidationError("Please check the form.", { cause: error });
    }
  }
  return fromDatabaseError(error) ?? toAppError(error);
}

async function run<T>(actor: OrgActor, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await withDbContext(dbContext(actor), fn);
  } catch (error) {
    throw requestErrorFor(error);
  }
}

// ---------------------------------------------------------------------------- reads

interface SummaryRow extends Record<string, unknown> {
  id: string;
  status: AssessmentRequestStatus;
  enrollment_id: string;
  program_id: string;
  program_name: string;
  cohort_name: string;
  learner_user_id: string;
  learner_name: string | null;
  learner_email: string | null;
  requested_at: Date | string;
  questions_sent_at: Date | string | null;
  submitted_at: Date | string | null;
  marked_at: Date | string | null;
  total_marks: number | null;
  pass_marks: number | null;
  awarded_marks: number | null;
}

const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));
const toDateOrNull = (v: Date | string | null) => (v === null ? null : toDate(v));

function toSummary(r: SummaryRow): AssessmentRequestSummary {
  return {
    id: r.id,
    status: r.status,
    enrollmentId: r.enrollment_id,
    programId: r.program_id,
    programName: r.program_name,
    cohortName: r.cohort_name,
    learner: {
      id: r.learner_user_id,
      name: r.learner_name?.trim() || r.learner_email || "Learner",
      email: r.learner_email,
    },
    requestedAt: toDate(r.requested_at),
    questionsSentAt: toDateOrNull(r.questions_sent_at),
    submittedAt: toDateOrNull(r.submitted_at),
    markedAt: toDateOrNull(r.marked_at),
    totalMarks: r.total_marks,
    passMarks: r.pass_marks,
    awardedMarks: r.awarded_marks,
  };
}

const SUMMARY_SELECT = sql`
  SELECT q.id, q.status, q.enrollment_id, q.program_id, p.name::text AS program_name,
         k.name::text AS cohort_name, q.learner_user_id, u.name AS learner_name,
         u.email::text AS learner_email, q.requested_at, q.questions_sent_at, q.submitted_at,
         q.marked_at, q.total_marks, q.pass_marks, q.awarded_marks
    FROM assessment_requests q
    JOIN programs p ON p.organization_id = q.organization_id AND p.id = q.program_id
    JOIN enrollments e ON e.organization_id = q.organization_id AND e.id = q.enrollment_id
    JOIN cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
    LEFT JOIN users u ON u.id = q.learner_user_id`;

/** Which requests a staff list shows. "to_do" = waiting for the trainer (new or answered). */
export const REQUEST_FILTERS = ["to_do", "waiting", "done", "all"] as const;
export type RequestFilter = (typeof REQUEST_FILTERS)[number];

const FILTER_STATUSES: Record<RequestFilter, AssessmentRequestStatus[] | null> = {
  to_do: ["requested", "submitted"],
  waiting: ["questions_sent"],
  done: ["passed", "failed"],
  all: null,
};

/**
 * Staff: the requests the caller may assess (RLS: managers all, assessors only cohorts they
 * actively train), newest first. To-do items (new requests and answers to mark) first.
 */
export async function listAssessmentRequests(
  actor: OrgActor,
  filter: RequestFilter = "to_do",
): Promise<AssessmentRequestSummary[]> {
  const statuses = FILTER_STATUSES[filter];
  return run(actor, async (tx) => {
    const result = await tx.execute<SummaryRow>(sql`${SUMMARY_SELECT}
      WHERE q.organization_id = ${actor.org.id}::uuid
        AND app.can_record_assessment(q.organization_id, q.enrollment_id)
        ${statuses ? sql`AND q.status::text = ANY (${`{${statuses.join(",")}}`}::text[])` : sql``}
      ORDER BY CASE q.status WHEN 'submitted' THEN 0 WHEN 'requested' THEN 1
                             WHEN 'questions_sent' THEN 2 ELSE 3 END,
               coalesce(q.submitted_at, q.requested_at) DESC, q.id
      LIMIT 500`);
    return result.rows.map(toSummary);
  });
}

/** How many requests wait for the caller (new requests + answers to mark). */
export async function countAssessmentRequestsToDo(actor: OrgActor): Promise<number> {
  return run(actor, async (tx) => {
    const result = await tx.execute<{ n: number | string }>(sql`
      SELECT count(*) AS n FROM assessment_requests q
       WHERE q.organization_id = ${actor.org.id}::uuid
         AND q.status IN ('requested', 'submitted')
         AND app.can_record_assessment(q.organization_id, q.enrollment_id)`);
    return Number(result.rows[0]?.n ?? 0);
  });
}

async function loadDetail(
  tx: Tx,
  actor: OrgActor,
  id: string,
  mode: "staff" | "learner",
): Promise<AssessmentRequestDetail> {
  const rows = await tx.execute<
    SummaryRow & {
      feedback: string | null;
      sent_by_name: string | null;
      marked_by_name: string | null;
      enrollment_status: string;
      enrolled_at: Date | string;
      cohort_id: string;
      courses_required: number | string;
      courses_completed: number | string;
      certificate_id: string | null;
    }
  >(sql`
    SELECT s.*, q2.feedback, e.status::text AS enrollment_status, e.created_at AS enrolled_at,
           e.cohort_id,
           nullif(btrim(coalesce(sb.name, '')), '') AS sent_by_name,
           nullif(btrim(coalesce(mb.name, '')), '') AS marked_by_name,
           (SELECT count(*) FROM credential_requirements r
             WHERE r.organization_id = q2.organization_id AND r.program_id = q2.program_id
               AND r.status = 'active' AND r.kind::text = 'course') AS courses_required,
           (SELECT count(*) FROM credential_requirements r
             WHERE r.organization_id = q2.organization_id AND r.program_id = q2.program_id
               AND r.status = 'active' AND r.kind::text = 'course'
               AND EXISTS (SELECT 1 FROM completions x
                            WHERE x.organization_id = e.organization_id
                              AND x.enrollment_id = e.id AND x.status = 'active'
                              AND x.kind::text = 'course' AND x.course_id = r.course_id))
             AS courses_completed,
           (SELECT c.id FROM certificates c
             WHERE c.organization_id = e.organization_id AND c.enrollment_id = e.id
               AND c.status = 'valid' LIMIT 1) AS certificate_id
      FROM (${SUMMARY_SELECT}
             WHERE q.organization_id = ${actor.org.id}::uuid AND q.id = ${id}::uuid) s
      JOIN assessment_requests q2 ON q2.organization_id = ${actor.org.id}::uuid AND q2.id = s.id
      JOIN enrollments e ON e.organization_id = q2.organization_id AND e.id = q2.enrollment_id
      LEFT JOIN users sb ON sb.id = q2.questions_sent_by_user_id
      LEFT JOIN users mb ON mb.id = q2.marked_by_user_id
     WHERE ${
       mode === "learner"
         ? sql`q2.learner_user_id = ${actor.user.id}::uuid`
         : sql`app.can_record_assessment(q2.organization_id, q2.enrollment_id)`
     }`);
  const r = rows.rows[0];
  if (!r) throw new NotFoundError("Assessment request not found.");
  const questions = await tx.execute<{
    id: string;
    position: number;
    question: string;
    marks: number;
    answer: string | null;
    awarded_marks: number | null;
  }>(sql`
    SELECT x.id, x.position, x.question, x.marks, x.answer, x.awarded_marks
      FROM assessment_request_questions x
     WHERE x.organization_id = ${actor.org.id}::uuid AND x.request_id = ${id}::uuid
     ORDER BY x.position`);
  return {
    ...toSummary(r),
    feedback: r.feedback,
    sentByName: r.sent_by_name,
    markedByName: r.marked_by_name,
    enrollment: {
      status: r.enrollment_status,
      enrolledAt: toDate(r.enrolled_at),
      cohortId: r.cohort_id,
    },
    courses: { completed: Number(r.courses_completed), required: Number(r.courses_required) },
    certificateId: r.certificate_id,
    questions: questions.rows.map((q) => ({
      id: q.id,
      position: q.position,
      question: q.question,
      marks: q.marks,
      answer: q.answer,
      awardedMarks: q.awarded_marks,
    })),
  };
}

/** Staff: one request with the learner's details, questions, answers and marks. */
export async function getAssessmentRequest(
  actor: OrgActor,
  id: string,
): Promise<AssessmentRequestDetail> {
  if (!idParam.safeParse(id).success) throw new NotFoundError("Assessment request not found.");
  return run(actor, (tx) => loadDetail(tx, actor, id, "staff"));
}

/** Learner: one of their OWN requests. */
export async function getMyAssessmentRequest(
  actor: OrgActor,
  id: string,
): Promise<AssessmentRequestDetail> {
  if (!idParam.safeParse(id).success) throw new NotFoundError("Assessment request not found.");
  return run(actor, (tx) => loadDetail(tx, actor, id, "learner"));
}

/**
 * Learner: for each of the given enrollments (their own), whether they may ask now, their
 * latest request and whether they have passed. Enrollments the learner can no longer read
 * (earlier membership) come back as not ready with no request.
 */
export async function listMyRequestStates(
  actor: OrgActor,
  enrollmentIds: string[],
): Promise<Record<string, MyRequestState>> {
  const ids = enrollmentIds.filter((id) => idParam.safeParse(id).success);
  if (ids.length === 0) return {};
  return run(actor, async (tx) => {
    const list = `{${ids.join(",")}}`;
    const requests = await tx.execute<SummaryRow>(sql`${SUMMARY_SELECT}
      WHERE q.organization_id = ${actor.org.id}::uuid
        AND q.learner_user_id = ${actor.user.id}::uuid
        AND q.enrollment_id = ANY (${list}::uuid[])
      ORDER BY q.requested_at DESC, q.id`);
    const ready = await tx.execute<{ id: string; ready: boolean | null }>(sql`
      SELECT x.id, app.assessment_request_ready(${actor.org.id}::uuid, x.id) AS ready
        FROM unnest(${list}::uuid[]) AS x(id)`);
    const out: Record<string, MyRequestState> = {};
    for (const row of ready.rows) {
      out[row.id] = {
        enrollmentId: row.id,
        ready: row.ready === true,
        latest: null,
        passed: false,
      };
    }
    for (const row of requests.rows) {
      const state = out[row.enrollment_id];
      if (!state) continue;
      if (!state.latest) state.latest = toSummary(row);
      if (row.status === "passed") state.passed = true;
    }
    return out;
  });
}

/** Learner: all their own requests, newest first (for the assessments list). */
export async function listMyAssessmentRequests(
  actor: OrgActor,
): Promise<AssessmentRequestSummary[]> {
  return run(actor, async (tx) => {
    const result = await tx.execute<SummaryRow>(sql`${SUMMARY_SELECT}
      WHERE q.organization_id = ${actor.org.id}::uuid
        AND q.learner_user_id = ${actor.user.id}::uuid
      ORDER BY q.requested_at DESC, q.id
      LIMIT 200`);
    return result.rows.map(toSummary);
  });
}

// ---------------------------------------------------------------------------- writes

/** Learner: ask for the assessment of one of their enrollments. Returns the request id. */
export async function requestAssessment(
  actor: OrgActor,
  enrollmentId: string,
): Promise<{ id: string }> {
  if (!idParam.safeParse(enrollmentId).success) throw new NotFoundError("Enrollment not found.");
  return run(actor, async (tx) => {
    const result = await tx.execute<{ id: string }>(
      sql`SELECT app.assessment_request_create(${actor.org.id}::uuid, ${enrollmentId}::uuid) AS id`,
    );
    return { id: result.rows[0].id };
  });
}

/** Trainer: send the questions (marks per question) and the passing marks. */
export async function sendQuestions(
  actor: OrgActor,
  requestId: string,
  input: unknown,
): Promise<void> {
  if (!idParam.safeParse(requestId).success) {
    throw new NotFoundError("Assessment request not found.");
  }
  const data = parse(questionsSchema, input);
  await run(actor, async (tx) => {
    await tx.execute(sql`SELECT app.assessment_request_send_questions(
      ${actor.org.id}::uuid, ${requestId}::uuid, ${JSON.stringify(data.questions)}::jsonb,
      ${data.passMarks}::integer)`);
  });
}

/** Learner: send an answer for every question. */
export async function submitAnswers(
  actor: OrgActor,
  requestId: string,
  input: unknown,
): Promise<void> {
  if (!idParam.safeParse(requestId).success) {
    throw new NotFoundError("Assessment request not found.");
  }
  const data = parse(answersSchema, input);
  await run(actor, async (tx) => {
    await tx.execute(sql`SELECT app.assessment_request_submit_answers(
      ${actor.org.id}::uuid, ${requestId}::uuid, ${JSON.stringify(data)}::jsonb)`);
  });
}

export interface MarkResult {
  passed: boolean;
  awardedMarks: number;
  certificateId: string | null;
}

/** Trainer: mark every answer (0..its marks) with optional feedback. */
export async function markAnswers(
  actor: OrgActor,
  requestId: string,
  input: unknown,
): Promise<MarkResult> {
  if (!idParam.safeParse(requestId).success) {
    throw new NotFoundError("Assessment request not found.");
  }
  const data = parse(marksSchema, input);
  return run(actor, async (tx) => {
    const result = await tx.execute<{
      passed: boolean;
      awarded_marks: number;
      certificate_id: string | null;
    }>(sql`SELECT * FROM app.assessment_request_mark(
      ${actor.org.id}::uuid, ${requestId}::uuid, ${JSON.stringify(data.marks)}::jsonb,
      ${data.feedback})`);
    const row = result.rows[0];
    return {
      passed: row.passed,
      awardedMarks: row.awarded_marks,
      certificateId: row.certificate_id,
    };
  });
}

/** One marked trainer assessment (evidence packs: staff and the learner, through RLS). */
export interface AssessmentResult {
  attemptNumber: number;
  markedAt: Date;
  awardedMarks: number;
  totalMarks: number;
  passMarks: number;
  passed: boolean;
}

/** The enrollment's MARKED assessments, oldest first (numbered 1, 2, ...). Visible rows only. */
export async function listAssessmentResults(
  actor: OrgActor,
  enrollmentId: string,
): Promise<AssessmentResult[]> {
  if (!idParam.safeParse(enrollmentId).success) return [];
  return run(actor, async (tx) => {
    const result = await tx.execute<{
      status: AssessmentRequestStatus;
      marked_at: Date | string;
      awarded_marks: number;
      total_marks: number;
      pass_marks: number;
    }>(sql`
      SELECT q.status, q.marked_at, q.awarded_marks, q.total_marks, q.pass_marks
        FROM assessment_requests q
       WHERE q.organization_id = ${actor.org.id}::uuid AND q.enrollment_id = ${enrollmentId}::uuid
         AND q.status IN ('passed', 'failed')
       ORDER BY q.marked_at, q.id`);
    return result.rows.map((r, i) => ({
      attemptNumber: i + 1,
      markedAt: toDate(r.marked_at),
      awardedMarks: r.awarded_marks,
      totalMarks: r.total_marks,
      passMarks: r.pass_marks,
      passed: r.status === "passed",
    }));
  });
}

/** Staff: one enrollment's requests (newest first) - only when the caller may assess it. */
export async function listEnrollmentRequests(
  actor: OrgActor,
  enrollmentId: string,
): Promise<AssessmentRequestSummary[]> {
  if (!idParam.safeParse(enrollmentId).success) return [];
  return run(actor, async (tx) => {
    const result = await tx.execute<SummaryRow>(sql`${SUMMARY_SELECT}
      WHERE q.organization_id = ${actor.org.id}::uuid AND q.enrollment_id = ${enrollmentId}::uuid
        AND app.can_record_assessment(q.organization_id, q.enrollment_id)
      ORDER BY q.requested_at DESC, q.id`);
    return result.rows.map(toSummary);
  });
}
