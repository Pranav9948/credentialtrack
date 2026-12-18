"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import type { AskResponse, PublicAnswer, PublicStatus } from "@/server/assistant/public-answer";
import {
  CLIENT_TIMEOUT_MS,
  FAILED,
  LIMITS,
  MAX_QUESTION_CHARACTERS,
  NOT_FOUND,
  REFUSALS,
  TIMEOUT,
  UNAVAILABLE,
  questionsLeftText,
  resetText,
  sourceLabel,
} from "./format";

/**
 * Stage 14.6: the question form and the answer. The question, the rebuilt question and the answer
 * live only in this component's memory: never in the URL, storage, cookies or the server's logs.
 * The request goes to the POST route (never a Server Action, whose arguments Next.js can print).
 */
type View =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "done"; answer: PublicAnswer }
  | { state: "timeout" }
  | { state: "failed"; message: string; signIn?: boolean };

export function AskForm({ slug, initial }: { slug: string; initial: PublicStatus }) {
  const [question, setQuestion] = useState("");
  const [view, setView] = useState<View>({ state: "idle" });
  const [status, setStatus] = useState(initial);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const ids = { question: useId(), hint: useId(), error: useId(), count: useId() };
  const loading = view.state === "loading";
  const outOfQuestions = status.questionsLeft <= 0;

  // Move the focus to the result, so keyboard and screen reader users get it at once.
  useEffect(() => {
    if (view.state !== "idle" && view.state !== "loading") resultRef.current?.focus();
  }, [view]);

  async function ask(event?: FormEvent) {
    event?.preventDefault();
    if (loading) return;
    const text = question.trim();
    if (text === "") {
      setFieldError("Please type a question.");
      return;
    }
    setFieldError(null);
    setView({ state: "loading" });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
    try {
      const response = await fetch(`/api/v1/orgs/${encodeURIComponent(slug)}/assistant/questions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: text }),
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      const json = (await response.json().catch(() => null)) as {
        data?: AskResponse;
        error?: { code?: string; message?: string };
      } | null;
      if (response.ok && json?.data) {
        setView({ state: "done", answer: json.data.answer });
        if (json.data.status) setStatus(json.data.status);
        else if (json.data.answer.kind === "limit") setStatus((s) => ({ ...s, questionsLeft: 0 }));
        return;
      }
      if (response.status === 400 && json?.error?.message) {
        setView({ state: "idle" });
        setFieldError(json.error.message);
        return;
      }
      if (response.status === 401) {
        setView({
          state: "failed",
          message: "Your session has ended. Please sign in again.",
          signIn: true,
        });
        return;
      }
      if (response.status === 403 || response.status === 404) {
        setView({
          state: "failed",
          message: "You can no longer use the assistant in this organization.",
        });
        return;
      }
      setView({ state: "failed", message: response.status === 503 ? UNAVAILABLE : FAILED });
    } catch {
      setView(
        controller.signal.aborted ? { state: "timeout" } : { state: "failed", message: FAILED },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={ask} className="ui-card flex flex-col gap-3 px-5 py-5 sm:px-6" noValidate>
        <label htmlFor={ids.question} className="font-medium text-[var(--ui-text)]">
          Your question
        </label>
        <p id={ids.hint} className="text-sm text-[var(--ui-text-muted)]">
          Ask about the topics of your courses, for example “When must gloves be changed?”. Do not
          type names, patient details or other personal information.
        </p>
        <textarea
          id={ids.question}
          name="question"
          rows={3}
          maxLength={MAX_QUESTION_CHARACTERS}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void ask();
          }}
          disabled={outOfQuestions}
          aria-invalid={fieldError ? true : undefined}
          aria-describedby={[ids.hint, ids.count, fieldError ? ids.error : ""]
            .filter(Boolean)
            .join(" ")}
          autoComplete="off"
          spellCheck
          className="ui-input min-h-24 py-2"
        />
        <p id={ids.count} className="text-xs text-[var(--ui-text-subtle)] tabular-nums">
          {`${question.length} / ${MAX_QUESTION_CHARACTERS} characters`}
        </p>
        {fieldError && (
          <p id={ids.error} role="alert" className="text-sm text-red-700 dark:text-red-300">
            {fieldError}
          </p>
        )}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-[var(--ui-text-muted)]" aria-live="polite">
            {questionsLeftText(status.questionsLeft)}
            {" · "}
            <span>
              {"New questions from "}
              <LocalTime iso={status.resetsAt} />
            </span>
          </p>
          <button
            type="submit"
            disabled={loading || outOfQuestions}
            aria-disabled={loading || outOfQuestions}
            className="ui-btn ui-btn-primary min-h-11 px-5"
          >
            {loading ? "Asking…" : "Ask"}
          </button>
        </div>
      </form>

      <div
        ref={resultRef}
        tabIndex={-1}
        aria-live="polite"
        aria-busy={loading}
        className="outline-none"
      >
        {loading && (
          <div role="status" className="ui-card flex items-center gap-3 px-5 py-5 sm:px-6">
            <span
              aria-hidden="true"
              className="size-5 animate-spin rounded-full border-2 border-[var(--ui-border)] border-t-brand-600 motion-reduce:animate-none"
            />
            <span className="text-sm text-[var(--ui-text-muted)]">
              Looking in your approved training material… This can take up to half a minute.
            </span>
          </div>
        )}
        {view.state === "done" && (
          <Result answer={view.answer} resetsAt={status.resetsAt} onRetry={() => void ask()} />
        )}
        {view.state === "timeout" && <Problem text={TIMEOUT} onRetry={() => void ask()} />}
        {view.state === "failed" &&
          (view.signIn ? (
            <Problem text={view.message} link={{ href: "/auth/login", label: "Sign in" }} />
          ) : (
            <Problem text={view.message} onRetry={() => void ask()} />
          ))}
      </div>
    </div>
  );
}

/** Rendered only in the browser: the server does not know the reader's time zone. */
function LocalTime({ iso }: { iso: string }) {
  const text = useSyncExternalStore(
    noSubscription,
    () => resetText(iso),
    () => null,
  );
  return <time dateTime={iso}>{text ?? "midnight UTC"}</time>;
}
const noSubscription = () => () => {};

export function Result({
  answer,
  resetsAt,
  onRetry,
}: {
  answer: PublicAnswer;
  resetsAt: string;
  onRetry: () => void;
}) {
  switch (answer.kind) {
    case "answer":
      return (
        <section
          aria-labelledby="assistant-answer"
          className="ui-card flex flex-col gap-4 px-5 py-5 sm:px-6"
        >
          <h2 id="assistant-answer" className="text-lg font-semibold text-[var(--ui-text)]">
            Answer from your training material
          </h2>
          <ul className="flex flex-col gap-2">
            {answer.statements.map((s, i) => (
              <li key={i} className="text-[var(--ui-text)]">
                {s.text}{" "}
                <a
                  href={`#assistant-source-${s.source + 1}`}
                  className="text-sm font-medium text-brand-700 underline dark:text-brand-300"
                  aria-label={`Source ${s.source + 1}: ${sourceLabel(answer.sources[s.source])}`}
                >
                  {`[${s.source + 1}]`}
                </a>
              </li>
            ))}
          </ul>
          <div>
            <h3 className="text-sm font-semibold text-[var(--ui-text)]">Sources</h3>
            <ol className="mt-1 flex flex-col gap-1 text-sm text-[var(--ui-text-muted)]">
              {answer.sources.map((s, i) => (
                <li key={i} id={`assistant-source-${i + 1}`}>
                  {`[${i + 1}] ${sourceLabel(s)}`}
                </li>
              ))}
            </ol>
          </div>
          <p className="text-xs text-[var(--ui-text-subtle)]">
            The assistant can make mistakes. Check important points in the material itself, and
            follow your workplace procedures.
          </p>
          <SentQuestion asked={answer.asked} leftOut={answer.leftOut} />
        </section>
      );
    case "not_found":
      return (
        <Notice title={NOT_FOUND.title} text={NOT_FOUND.text}>
          <SentQuestion asked={answer.asked} leftOut={answer.leftOut} />
        </Notice>
      );
    case "refused": {
      const r = REFUSALS[answer.reason];
      return (
        <Notice title={r.title} text={r.text} tone="warning">
          {answer.words && answer.words.length > 0 && (
            <p className="text-sm text-[var(--ui-text-muted)]">
              {"Words that could not be checked: "}
              <span className="font-medium text-[var(--ui-text)]">{answer.words.join(", ")}</span>
            </p>
          )}
          <SentQuestion asked={answer.asked} leftOut={answer.leftOut} />
        </Notice>
      );
    }
    case "limit":
      return (
        <Notice title={LIMITS[answer.scope]} tone="warning">
          <p className="text-sm text-[var(--ui-text-muted)]">
            {"You can ask again from "}
            <LocalTime iso={resetsAt} />.
          </p>
        </Notice>
      );
    case "disabled":
      return (
        <Notice
          title="The AI assistant is turned off"
          text="It was turned off for this organization, or you are no longer a member. Reload the page to see the current state."
          tone="warning"
        />
      );
    case "unavailable":
      return (
        <Problem text={UNAVAILABLE} onRetry={onRetry}>
          <SentQuestion asked={answer.asked} leftOut={answer.leftOut} />
        </Problem>
      );
  }
}

/** The rebuilt question the model really got (privacy screening), shown once and never saved. */
function SentQuestion({ asked, leftOut }: { asked?: string; leftOut?: string[] }) {
  if (asked === undefined) return null;
  return (
    <div className="rounded-control border border-[var(--ui-border)] bg-[var(--ui-surface-muted,transparent)] px-4 py-3">
      <h3 className="text-sm font-semibold text-[var(--ui-text)]">Question sent to the AI</h3>
      <p className="mt-1 text-sm break-words text-[var(--ui-text)]">
        <q>{asked}</q>
      </p>
      {leftOut && leftOut.length > 0 && (
        <p className="mt-1 text-xs text-[var(--ui-text-muted)]">
          {`Left out by the privacy check: ${leftOut.join(", ")}`}
        </p>
      )}
      <p className="mt-1 text-xs text-[var(--ui-text-subtle)]">
        Privacy screening rebuilt your question. If this changed what you meant, ask again in other
        words.
      </p>
    </div>
  );
}

function Notice({
  title,
  text,
  tone = "neutral",
  children,
}: {
  title: string;
  text?: string;
  tone?: "neutral" | "warning";
  children?: React.ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={`ui-card flex flex-col gap-3 px-5 py-5 sm:px-6 ${
        tone === "warning" ? "border-amber-300 dark:border-amber-800" : ""
      }`}
    >
      <h2 className="text-lg font-semibold text-[var(--ui-text)]">{title}</h2>
      {text && <p className="text-sm text-[var(--ui-text-muted)]">{text}</p>}
      {children}
    </section>
  );
}

function Problem({
  text,
  onRetry,
  link,
  children,
}: {
  text: string;
  onRetry?: () => void;
  link?: { href: string; label: string };
  children?: React.ReactNode;
}) {
  return (
    <section
      role="alert"
      className="ui-card flex flex-col gap-3 border-red-200 px-5 py-5 sm:px-6 dark:border-red-900"
    >
      <p className="text-sm text-[var(--ui-text)]">{text}</p>
      {children}
      <div>
        {onRetry && (
          <button type="button" onClick={onRetry} className="ui-btn ui-btn-secondary">
            Try again
          </button>
        )}
        {link && (
          <a href={link.href} className="ui-btn ui-btn-secondary">
            {link.label}
          </a>
        )}
      </div>
    </section>
  );
}
