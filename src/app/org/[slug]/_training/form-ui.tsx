"use client";

import { startTransition } from "react";
import type { TrainingFormState } from "./actions";

/**
 * Form pieces shared by the redesigned detail pages (program, cohort). Display only: the forms
 * that use them call the same Server Actions as before, and the server validates everything.
 */

export const idle: TrainingFormState = { status: "idle" };

export const labelClass = "text-sm font-medium text-[var(--ui-text)]";
export const hintClass = "text-xs text-[var(--ui-text-subtle)]";
const invalidClass =
  "border-red-400 focus-visible:outline-red-500 dark:border-red-700 dark:focus-visible:outline-red-400";

export function ResultMessage({ state }: { state: TrainingFormState }) {
  if (!state.message) return null;
  const error = state.status === "error";
  return (
    <p
      role="status"
      className={`flex items-start gap-2 rounded-control border px-3 py-2 text-sm ${
        error
          ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200"
          : "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200"
      }`}
    >
      <span aria-hidden="true" className="font-semibold">
        {error ? "!" : "✓"}
      </span>
      <span>{state.message}</span>
    </p>
  );
}

/** Label + control + hint + the server's message for this field (linked for screen readers). */
export function FormRow({
  id,
  label,
  optional,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  optional?: boolean;
  hint?: React.ReactNode;
  error?: string;
  children: (props: {
    id: string;
    "aria-describedby"?: string;
    "aria-invalid"?: true;
    className: string;
  }) => React.ReactNode;
}) {
  const describedBy = [error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(" ");
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className={labelClass}>
        {label}{" "}
        {optional && <span className="font-normal text-[var(--ui-text-subtle)]">(optional)</span>}
      </label>
      {children({
        id,
        "aria-describedby": describedBy || undefined,
        "aria-invalid": error ? true : undefined,
        className: `ui-input ${error ? invalidClass : ""}`,
      })}
      {error && (
        <p id={`${id}-error`} className="text-sm text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
      {hint && (
        <p id={`${id}-hint`} className={hintClass}>
          {hint}
        </p>
      )}
    </div>
  );
}

/** Submit through the action without React's automatic form reset (keeps values on errors). */
export function submitKeepingValues(
  e: React.FormEvent<HTMLFormElement>,
  dispatch: (fd: FormData) => void,
) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  startTransition(() => dispatch(fd));
}
