"use client";

import { useState } from "react";
import type { TrainingFormState } from "./actions";
import { ActionForm } from "./action-form";
import { totalOf } from "./assessment-request-format";

/**
 * Stage 13: the forms of the trainer-written assessment flow. Each form keeps its rows in
 * React state and sends them as ONE JSON field ("payload"); the server validates everything
 * again and the database decides. Totals shown here are only a preview.
 */

type Action = (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;

const textarea =
  "ui-input min-h-24 w-full resize-y font-normal leading-relaxed whitespace-pre-wrap";
const label = "flex min-w-0 flex-col gap-1.5 text-sm font-medium text-[var(--ui-text)]";

// ---------------------------------------------------------------------- learner: ask

/** "Ask for assessment" (learner, every course complete). */
export function RequestAssessmentButton({ action }: { action: Action }) {
  return (
    <ActionForm
      action={action}
      submitLabel="Ask for assessment"
      variant="brand"
      feedback="panel"
      lockAfterSuccess
      className="flex flex-col gap-2"
      confirm={{
        title: "Ask for your assessment?",
        description: (
          <p>
            Your trainer will be told that you finished your courses. They will write your questions
            and you will get a notification when they are ready.
          </p>
        ),
        confirmLabel: "Ask for assessment",
        pendingLabel: "Sending…",
        tone: "primary",
      }}
    />
  );
}

// ------------------------------------------------------------- trainer: write questions

interface QuestionRow {
  key: number;
  question: string;
  marks: string;
}

export function QuestionsForm({ action }: { action: Action }) {
  const [rows, setRows] = useState<QuestionRow[]>([{ key: 1, question: "", marks: "10" }]);
  const [nextKey, setNextKey] = useState(2);
  const [passMarks, setPassMarks] = useState("");
  const total = totalOf(rows.map((r) => r.marks));
  const update = (key: number, patch: Partial<QuestionRow>) =>
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const payload = JSON.stringify({
    questions: rows.map((r) => ({ question: r.question, marks: Number(r.marks) })),
    passMarks: Number(passMarks),
  });

  return (
    <ActionForm
      action={action}
      submitLabel="Send questions to the learner"
      variant="brand"
      feedback="panel"
      lockAfterSuccess
      className="flex flex-col gap-5"
      confirm={{
        title: "Send these questions?",
        description: (
          <p>
            The learner will be notified and can start answering. You cannot change the questions
            after sending them.
          </p>
        ),
        confirmLabel: "Send questions",
        pendingLabel: "Sending…",
        tone: "primary",
      }}
    >
      <input type="hidden" name="payload" value={payload} />
      <ol className="flex flex-col gap-4">
        {rows.map((r, i) => (
          <li key={r.key} className="ui-card flex flex-col gap-3 px-4 py-4">
            <label className={label}>
              Question {i + 1}
              <textarea
                className={textarea}
                value={r.question}
                maxLength={2000}
                required
                onChange={(e) => update(r.key, { question: e.target.value })}
              />
            </label>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <label className={`${label} w-36`}>
                Marks
                <input
                  type="number"
                  className="ui-input font-normal"
                  min={1}
                  max={1000}
                  step={1}
                  required
                  value={r.marks}
                  onChange={(e) => update(r.key, { marks: e.target.value })}
                />
              </label>
              {rows.length > 1 && (
                <button
                  type="button"
                  className="ui-btn min-h-9 border-red-200 px-3 text-sm text-red-700 hover:bg-red-50 dark:border-red-900 dark:text-red-300"
                  onClick={() => setRows((list) => list.filter((x) => x.key !== r.key))}
                >
                  Remove question {i + 1}
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
      {rows.length < 50 && (
        <button
          type="button"
          className="ui-btn ui-btn-secondary self-start"
          onClick={() => {
            setRows((list) => [...list, { key: nextKey, question: "", marks: "10" }]);
            setNextKey((k) => k + 1);
          }}
        >
          + Add another question
        </button>
      )}
      <div className="flex flex-wrap items-end gap-4 rounded-control bg-[var(--ui-surface-muted)] px-4 py-3">
        <p className="text-sm text-[var(--ui-text-muted)]">
          Total marks: <strong className="text-[var(--ui-text)] tabular-nums">{total}</strong>
        </p>
        <label className={`${label} w-44`}>
          Passing marks
          <input
            type="number"
            className="ui-input font-normal"
            min={1}
            max={total || undefined}
            step={1}
            required
            value={passMarks}
            onChange={(e) => setPassMarks(e.target.value)}
          />
        </label>
        <p className="text-xs text-[var(--ui-text-subtle)]">
          The learner passes when their marks are at least the passing marks.
        </p>
      </div>
    </ActionForm>
  );
}

// ------------------------------------------------------------------- learner: answer

export function AnswersForm({
  action,
  questions,
}: {
  action: Action;
  questions: { id: string; position: number; question: string; marks: number }[];
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const payload = JSON.stringify(questions.map((q) => ({ id: q.id, answer: answers[q.id] ?? "" })));
  const answered = questions.filter((q) => (answers[q.id] ?? "").trim() !== "").length;

  return (
    <ActionForm
      action={action}
      submitLabel="Send my answers"
      variant="brand"
      feedback="panel"
      lockAfterSuccess
      className="flex flex-col gap-5"
      confirm={{
        title: "Send your answers?",
        description: (
          <p>Your trainer will mark them. You cannot change your answers after sending them.</p>
        ),
        confirmLabel: "Send answers",
        pendingLabel: "Sending…",
        tone: "primary",
      }}
    >
      <input type="hidden" name="payload" value={payload} />
      <ol className="flex flex-col gap-4">
        {questions.map((q) => (
          <li key={q.id} className="ui-card flex flex-col gap-3 px-4 py-4">
            <div className="flex items-start justify-between gap-3">
              <p className="font-medium break-words whitespace-pre-wrap text-[var(--ui-text)]">
                <span className="text-[var(--ui-text-subtle)]">{q.position}. </span>
                {q.question}
              </p>
              <span className="shrink-0 text-sm text-[var(--ui-text-muted)]">{q.marks} marks</span>
            </div>
            <label className={label}>
              Your answer
              <textarea
                className={textarea}
                maxLength={5000}
                required
                value={answers[q.id] ?? ""}
                onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))}
              />
            </label>
          </li>
        ))}
      </ol>
      <p className="text-sm text-[var(--ui-text-muted)]">
        Answered {answered} of {questions.length} questions.
      </p>
    </ActionForm>
  );
}

// --------------------------------------------------------------------- trainer: mark

export function MarkingForm({
  action,
  questions,
  passMarks,
}: {
  action: Action;
  questions: {
    id: string;
    position: number;
    question: string;
    marks: number;
    answer: string | null;
  }[];
  passMarks: number;
}) {
  const [marks, setMarks] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState("");
  const total = totalOf(questions.map((q) => marks[q.id] ?? ""));
  const possible = questions.reduce((sum, q) => sum + q.marks, 0);
  const payload = JSON.stringify({
    marks: questions.map((q) => ({
      id: q.id,
      marks: marks[q.id] === undefined || marks[q.id] === "" ? Number.NaN : Number(marks[q.id]),
    })),
    feedback,
  });
  const passing = total >= passMarks;

  return (
    <ActionForm
      action={action}
      submitLabel="Save marks"
      variant="brand"
      feedback="panel"
      lockAfterSuccess
      className="flex flex-col gap-5"
      confirm={{
        title: "Save these marks?",
        description: (
          <p>
            {total} of {possible} marks: the learner {passing ? "passes" : "does not pass"}.
            {passing
              ? " Their certificate is issued automatically when every requirement is met."
              : " They can ask for a new assessment."}{" "}
            Marks cannot be changed after saving.
          </p>
        ),
        confirmLabel: "Save marks",
        pendingLabel: "Saving…",
        tone: "primary",
      }}
    >
      <input type="hidden" name="payload" value={payload} />
      <ol className="flex flex-col gap-4">
        {questions.map((q) => (
          <li key={q.id} className="ui-card flex flex-col gap-3 px-4 py-4">
            <p className="font-medium break-words whitespace-pre-wrap text-[var(--ui-text)]">
              <span className="text-[var(--ui-text-subtle)]">{q.position}. </span>
              {q.question}
            </p>
            <div className="rounded-control bg-[var(--ui-surface-muted)] px-3 py-2 text-sm">
              <p className="text-xs font-medium text-[var(--ui-text-subtle)]">
                Learner&apos;s answer
              </p>
              <p className="mt-0.5 break-words whitespace-pre-wrap text-[var(--ui-text)]">
                {q.answer}
              </p>
            </div>
            <label className={`${label} w-44`}>
              Marks (0 to {q.marks})
              <input
                type="number"
                className="ui-input font-normal"
                min={0}
                max={q.marks}
                step={1}
                required
                value={marks[q.id] ?? ""}
                onChange={(e) => setMarks((m) => ({ ...m, [q.id]: e.target.value }))}
              />
            </label>
          </li>
        ))}
      </ol>
      <label className={label}>
        <span>
          Feedback for the learner{" "}
          <span className="font-normal text-[var(--ui-text-subtle)]">(optional)</span>
        </span>
        <textarea
          className={textarea}
          maxLength={2000}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
        />
      </label>
      <p className="rounded-control bg-[var(--ui-surface-muted)] px-4 py-3 text-sm text-[var(--ui-text-muted)]">
        Total: <strong className="text-[var(--ui-text)] tabular-nums">{total}</strong> of {possible}{" "}
        marks · passing marks {passMarks} ·{" "}
        <strong className={passing ? "text-emerald-700 dark:text-emerald-300" : ""}>
          {passing ? "Pass" : "Not passed yet"}
        </strong>
      </p>
    </ActionForm>
  );
}
