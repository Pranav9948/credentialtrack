"use client";

import { useActionState, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { TrainingFormState } from "./actions";
import { submitButtonState } from "./action-form-state";

const idle: TrainingFormState = { status: "idle" };
const styles = {
  primary:
    "rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300",
  subtle:
    "rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-900",
  /** Design-system primary button (opt-in; used by the redesigned Programs page). */
  brand: "ui-btn ui-btn-primary w-full disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto",
  /** Design-system secondary button (opt-in; used by the Reports export buttons). */
  brandSecondary:
    "ui-btn ui-btn-secondary w-full disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto",
  danger:
    "rounded-md border border-zinc-300 px-3 py-1.5 text-sm text-red-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-900",
  /** Design-system small secondary button (opt-in; used by the redesigned Program page). */
  compact:
    "ui-btn ui-btn-secondary min-h-8 px-2.5 text-xs disabled:cursor-not-allowed disabled:opacity-60",
  /** Design-system small destructive outline button (opt-in; used by the redesigned Course page). */
  compactDanger:
    "ui-btn min-h-8 border-red-200 px-2.5 text-xs text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/50",
  /** Design-system destructive outline button (opt-in). */
  brandDanger:
    "ui-btn min-h-9 border-red-200 px-3 text-sm text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/50",
};

/** ↑ / ↓ buttons for reordering (an end item gets no button in that direction). */
export function MoveButtons({
  up,
  down,
  variant = "subtle",
  itemName,
}: {
  up?: (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;
  down?: (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;
  /** Button style (opt-in; defaults to the original look). */
  variant?: keyof typeof styles;
  /** When given, screen readers hear "Move <itemName> up/down" instead of the arrow. */
  itemName?: string;
}) {
  return (
    <div className="flex gap-1">
      {up && (
        <ActionForm
          action={up}
          submitLabel="↑"
          submitAriaLabel={itemName ? `Move ${itemName} up` : undefined}
          variant={variant}
          className="flex flex-col"
        />
      )}
      {down && (
        <ActionForm
          action={down}
          submitLabel="↓"
          submitAriaLabel={itemName ? `Move ${itemName} down` : undefined}
          variant={variant}
          className="flex flex-col"
        />
      )}
    </div>
  );
}

/** Opt-in: ask in an in-page dialog (instead of the browser's confirm box) before submitting. */
export interface ActionConfirm {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  tone?: "danger" | "primary";
  /**
   * Extra form fields shown inside the dialog (e.g. an optional note). The dialog is rendered
   * inside this form, so they are submitted with it.
   */
  fields?: ReactNode;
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
  feedback = "text",
  confirm: confirmDialog,
  submitAriaLabel,
  children,
}: {
  action: (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;
  submitLabel: string;
  variant?: keyof typeof styles;
  confirmText?: string;
  /** Opt-in in-page confirmation dialog (used instead of confirmText when given). */
  confirm?: ActionConfirm;
  /** Accessible name for the submit button when its visible label is only a symbol. */
  submitAriaLabel?: string;
  className?: string;
  /**
   * Stage 10.8: keep the button disabled after a success (approve / reject / revoke), so a
   * second click before the page refreshes cannot send the same decision again. The server and
   * the database still refuse a second decision on their own.
   */
  lockAfterSuccess?: boolean;
  /** "panel": show the result as a coloured box (opt-in). Default "text" keeps the plain lines. */
  feedback?: "text" | "panel";
  children?: ReactNode;
}) {
  const [state, formAction, pending] = useActionState(action, idle);
  const button = submitButtonState(state, pending, lockAfterSuccess, submitLabel);
  const extra = Object.entries(state.fieldErrors ?? {}).filter(([, m]) => m !== state.message);
  const formId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  // Dialog mode: guard against a second submit before `pending` turns true, and close the
  // dialog once the action has finished.
  const submitting = useRef(false);
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !pending) {
      submitting.current = false;
      setConfirming(false);
    }
    wasPending.current = pending;
  }, [pending]);

  return (
    <form
      id={formId}
      action={formAction}
      className={className}
      onSubmit={(e) => {
        if (confirmDialog) {
          if (submitting.current || pending) e.preventDefault();
          else submitting.current = true;
          return;
        }
        if (confirmText && !confirm(confirmText)) e.preventDefault();
      }}
    >
      {children}
      <div>
        {confirmDialog ? (
          <button
            ref={trigger}
            type="button"
            disabled={button.disabled}
            aria-haspopup="dialog"
            aria-label={submitAriaLabel}
            onClick={() => setConfirming(true)}
            className={styles[variant]}
          >
            {button.label}
          </button>
        ) : (
          <button
            type="submit"
            disabled={button.disabled}
            aria-label={submitAriaLabel}
            className={styles[variant]}
          >
            {button.label}
          </button>
        )}
      </div>
      {confirmDialog && (
        <ConfirmDialog
          open={confirming}
          onClose={() => setConfirming(false)}
          returnFocusRef={trigger}
          formId={formId}
          tone={confirmDialog.tone ?? "danger"}
          title={confirmDialog.title}
          description={confirmDialog.description}
          confirmLabel={confirmDialog.confirmLabel}
          pendingLabel={confirmDialog.pendingLabel}
          pending={pending}
        >
          {confirmDialog.fields}
        </ConfirmDialog>
      )}
      {feedback === "panel" ? (
        <FeedbackPanel state={state} extra={extra.map(([, m]) => m)} />
      ) : (
        <>
          {state.message && (
            <p
              role="status"
              className={
                state.status === "error" ? "text-sm text-red-600" : "text-sm text-green-700"
              }
            >
              {state.message}
            </p>
          )}
          {extra.map(([key, message]) => (
            <p key={key} className="text-sm text-red-600">
              {message}
            </p>
          ))}
        </>
      )}
    </form>
  );
}

/** Opt-in result box for ActionForm (feedback="panel"): green for success, red for errors. */
function FeedbackPanel({ state, extra }: { state: TrainingFormState; extra: string[] }) {
  if (!state.message && extra.length === 0) return null;
  const error = state.status === "error";
  return (
    <div
      role="status"
      className={`flex items-start gap-2 rounded-control border px-3 py-2.5 text-sm ${
        error
          ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200"
          : "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200"
      }`}
    >
      <span aria-hidden="true" className="mt-px font-semibold">
        {error ? "!" : "✓"}
      </span>
      <div className="flex flex-col gap-1">
        {state.message && <p>{state.message}</p>}
        {extra.map((m) => (
          <p key={m}>{m}</p>
        ))}
      </div>
    </div>
  );
}
