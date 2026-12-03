"use client";

import { useActionState, type ReactNode } from "react";
import type { TrainingFormState } from "./actions";
import { submitButtonState } from "./action-form-state";

const idle: TrainingFormState = { status: "idle" };
const styles = {
  primary:
    "rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300",
  subtle:
    "rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-900",
  danger:
    "rounded-md border border-zinc-300 px-3 py-1.5 text-sm text-red-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-900",
};

/** ↑ / ↓ buttons for reordering (an end item gets no button in that direction). */
export function MoveButtons({
  up,
  down,
}: {
  up?: (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;
  down?: (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;
}) {
  return (
    <div className="flex gap-1">
      {up && <ActionForm action={up} submitLabel="↑" variant="subtle" className="flex flex-col" />}
      {down && (
        <ActionForm action={down} submitLabel="↓" variant="subtle" className="flex flex-col" />
      )}
    </div>
  );
}

/**
 * One form for every training action: the page binds the Server Action (with slug and ids) and
 * renders the fields; this shows the pending state, the result and field errors.
 */
export function ActionForm({
  action,
  submitLabel,
  variant = "primary",
  confirmText,
  className = "flex flex-col gap-3",
  lockAfterSuccess = false,
  children,
}: {
  action: (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;
  submitLabel: string;
  variant?: keyof typeof styles;
  confirmText?: string;
  className?: string;
  /**
   * Stage 10.8: keep the button disabled after a success (approve / reject / revoke), so a
   * second click before the page refreshes cannot send the same decision again. The server and
   * the database still refuse a second decision on their own.
   */
  lockAfterSuccess?: boolean;
  children?: ReactNode;
}) {
  const [state, formAction, pending] = useActionState(action, idle);
  const button = submitButtonState(state, pending, lockAfterSuccess, submitLabel);
  const extra = Object.entries(state.fieldErrors ?? {}).filter(([, m]) => m !== state.message);
  return (
    <form
      action={formAction}
      className={className}
      onSubmit={(e) => {
        if (confirmText && !confirm(confirmText)) e.preventDefault();
      }}
    >
      {children}
      <div>
        <button type="submit" disabled={button.disabled} className={styles[variant]}>
          {button.label}
        </button>
      </div>
      {state.message && (
        <p
          role="status"
          className={state.status === "error" ? "text-sm text-red-600" : "text-sm text-green-700"}
        >
          {state.message}
        </p>
      )}
      {extra.map(([key, message]) => (
        <p key={key} className="text-sm text-red-600">
          {message}
        </p>
      ))}
    </form>
  );
}
