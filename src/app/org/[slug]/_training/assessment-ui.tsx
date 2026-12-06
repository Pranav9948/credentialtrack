import type {
  EnrollmentAssessment,
  MyAttempt,
  StaffAttempt,
} from "@/server/training/assessment-attempts";
import type { MyAssessment } from "@/server/training/assessments";
import { ActionForm } from "./action-form";
import { recordAttemptAction, voidAttemptAction } from "./actions";
import { Badge, formatDate, inputClass } from "./ui";

/**
 * Stage 11.3: assessment results. Display only - PostgreSQL calculated every number shown here
 * (totals, score %, pass/fail). Voided attempts stay visible, marked, and never count.
 */

function Result({ passed, voided }: { passed: boolean; voided: boolean }) {
  if (voided) return <Badge>voided</Badge>;
  return passed ? (
    <span className="font-medium text-green-700">passed</span>
  ) : (
    <span className="font-medium text-red-700">not passed</span>
  );
}

function StaffAttemptRow({
  slug,
  attempt: t,
  canVoid,
}: {
  slug: string;
  attempt: StaffAttempt;
  canVoid: boolean;
}) {
  const voided = t.status === "voided";
  return (
    <li className={`flex flex-col gap-1 p-3 text-sm ${voided ? "text-zinc-500" : ""}`}>
      <p>
        <span className="font-medium">Attempt {t.attemptNumber}</span> ·{" "}
        <span className={voided ? "line-through" : ""}>
          {t.totalPoints}/{t.possiblePoints} ({t.scorePercent}%)
        </span>{" "}
        · pass mark {t.passMark}% · <Result passed={t.passed} voided={voided} />
      </p>
      <p className="text-zinc-500">
        Recorded {formatDate(t.recordedAt)} by{" "}
        {t.recordedBy ? t.recordedBy.name || "(no name)" : "(former member)"}
      </p>
      {t.note && <p className="text-zinc-600 dark:text-zinc-400">Note: {t.note}</p>}
      {voided && (
        <p className="text-red-700">
          Voided {formatDate(t.voidedAt)} by{" "}
          {t.voidedBy ? t.voidedBy.name || "(no name)" : "(former member)"}: {t.voidReason}
        </p>
      )}
      <details>
        <summary className="cursor-pointer text-zinc-500">Points per criterion</summary>
        <ul className="mt-1 pl-4">
          {t.scores.map((s) => (
            <li key={s.criterionId}>
              {s.name}: {s.points}/{s.maxPoints}
            </li>
          ))}
        </ul>
      </details>
      {canVoid && !voided && (
        <details>
          <summary className="cursor-pointer text-zinc-500">Void this attempt</summary>
          <ActionForm
            action={voidAttemptAction.bind(null, slug, t.id)}
            submitLabel="Void attempt"
            variant="danger"
            confirmText="Void this attempt? It stays in the history and no longer counts."
            lockAfterSuccess
            className="mt-2 flex items-start gap-2"
          >
            <input
              name="reason"
              placeholder="Reason (required)"
              maxLength={1000}
              required
              aria-label="Reason for voiding (required)"
              className={inputClass}
            />
          </ActionForm>
        </details>
      )}
    </li>
  );
}

/** Staff: a learner's assessments, attempts, and (when allowed) the record / void forms. */
export function StaffAssessments({
  slug,
  enrollmentId,
  assessments,
  canRecord,
  canVoid,
}: {
  slug: string;
  enrollmentId: string;
  assessments: EnrollmentAssessment[];
  canRecord: boolean;
  canVoid: boolean;
}) {
  if (assessments.length === 0) {
    return <p className="text-sm text-zinc-500">This program has no assessments.</p>;
  }
  return (
    <div className="flex flex-col gap-6">
      {assessments.map((a) => (
        <div key={a.id} className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">
            {a.title} {a.status === "archived" && <Badge>archived</Badge>}{" "}
            {a.passed && <span className="font-medium text-green-700">· passed</span>}
          </h3>
          <p className="text-sm text-zinc-500">
            Pass mark {a.passMark}% · {a.attemptsUsed} of {a.maxAttempts}{" "}
            {a.maxAttempts === 1 ? "attempt" : "attempts"} used · {a.possiblePoints} points
          </p>
          {a.attempts.length > 0 && (
            <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
              {a.attempts.map((t) => (
                <StaffAttemptRow key={t.id} slug={slug} attempt={t} canVoid={canVoid} />
              ))}
            </ul>
          )}
          {canRecord && a.status === "active" && a.attemptsLeft > 0 && (
            <details>
              <summary className="cursor-pointer text-sm font-medium">Record attempt</summary>
              <ActionForm
                action={recordAttemptAction.bind(null, slug, enrollmentId, a.id)}
                submitLabel="Record attempt"
                confirmText="Record this attempt? It cannot be edited afterwards."
                lockAfterSuccess
                className="mt-2 flex flex-col gap-2"
              >
                {a.criteria.map((c) => (
                  <label key={c.id} className="flex items-center gap-2 text-sm">
                    <input
                      name={`points:${c.id}`}
                      type="number"
                      min={0}
                      max={c.maxPoints}
                      step={1}
                      required
                      aria-label={`${c.name} points (0 to ${c.maxPoints})`}
                      className={`${inputClass} w-24`}
                    />
                    <span>
                      {c.name} <span className="text-zinc-500">/ {c.maxPoints}</span>
                    </span>
                  </label>
                ))}
                <input
                  name="note"
                  placeholder="Note for staff (optional, not shown to the learner)"
                  maxLength={1000}
                  className={inputClass}
                />
              </ActionForm>
            </details>
          )}
          {canRecord && a.status === "active" && a.attemptsLeft === 0 && (
            <p className="text-sm text-zinc-500">All attempts have been used.</p>
          )}
        </div>
      ))}
    </div>
  );
}

/** Learner: their program's assessments with their own results (no notes). */
export function LearnerAssessments({
  assessments,
  attempts,
}: {
  assessments: MyAssessment[];
  attempts: MyAttempt[];
}) {
  // Archived assessments still show when the learner has attempts on them.
  const ids = new Set(assessments.map((a) => a.id));
  const archivedWithAttempts = [
    ...new Map(
      attempts.filter((t) => !ids.has(t.assessmentId)).map((t) => [t.assessmentId, t]),
    ).values(),
  ];
  if (assessments.length === 0 && archivedWithAttempts.length === 0) return null;
  const results = (assessmentId: string) => attempts.filter((t) => t.assessmentId === assessmentId);
  const attemptList = (list: MyAttempt[]) =>
    list.length === 0 ? (
      <p className="text-zinc-500">No attempts yet.</p>
    ) : (
      <ul className="flex flex-col gap-1">
        {list.map((t) => (
          <li key={t.id} className={t.status === "voided" ? "text-zinc-500" : ""}>
            Attempt {t.attemptNumber}:{" "}
            <span className={t.status === "voided" ? "line-through" : ""}>
              {t.totalPoints}/{t.possiblePoints} ({t.scorePercent}%)
            </span>{" "}
            <Result passed={t.passed} voided={t.status === "voided"} />{" "}
            <span className="text-zinc-500">· {formatDate(t.recordedAt)}</span>
            <ul className="pl-4 text-zinc-600 dark:text-zinc-400">
              {t.scores.map((s) => (
                <li key={s.name}>
                  {s.name}: {s.points}/{s.maxPoints}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    );
  return (
    <div className="flex flex-col gap-2 text-sm">
      <h3 className="font-semibold">Assessments</h3>
      <ul className="flex flex-col gap-3">
        {assessments.map((a) => {
          const own = results(a.id);
          const used = own.filter((t) => t.status === "recorded").length;
          return (
            <li key={a.id}>
              <details>
                <summary className="cursor-pointer">
                  {a.title}{" "}
                  <span className="text-zinc-500">
                    · pass mark {a.passMark}% · {used} of {a.maxAttempts}{" "}
                    {a.maxAttempts === 1 ? "attempt" : "attempts"} used · {a.possiblePoints} points
                    {a.courseName && ` · ${a.courseName}`}
                  </span>
                  {own.some((t) => t.status === "recorded" && t.passed) && (
                    <span className="font-medium text-green-700"> · passed</span>
                  )}
                </summary>
                {a.description && (
                  <p className="mt-1 whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
                    {a.description}
                  </p>
                )}
                <ol className="mt-1 list-decimal pl-6 text-zinc-600 dark:text-zinc-400">
                  {a.criteria.map((c) => (
                    <li key={c.name}>
                      {c.name} — {c.maxPoints} points
                    </li>
                  ))}
                </ol>
                <div className="mt-2">{attemptList(own)}</div>
              </details>
            </li>
          );
        })}
        {archivedWithAttempts.map((t) => (
          <li key={t.assessmentId}>
            <details>
              <summary className="cursor-pointer">
                {t.assessmentTitle} <Badge>archived</Badge>
              </summary>
              <div className="mt-2">{attemptList(results(t.assessmentId))}</div>
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}
