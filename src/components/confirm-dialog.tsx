"use client";

import { useEffect, useId, useRef } from "react";

/**
 * Accessible confirmation dialog built on the native <dialog> element (focus trap, Escape and
 * focus return come from the browser). The confirm button is a normal submit button that
 * belongs to the form whose id is passed in, so the form's server action runs unchanged.
 *
 * While `pending` is true both buttons are disabled and Escape / backdrop clicks are ignored,
 * so the action cannot be sent twice or interrupted half-way.
 */
export function ConfirmDialog({
  open,
  onClose,
  formId,
  title,
  description,
  children,
  confirmLabel,
  pendingLabel,
  pending = false,
  tone = "primary",
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  /** id of the <form> the confirm button submits. */
  formId: string;
  title: string;
  description: React.ReactNode;
  /** Optional extra detail shown under the description. */
  children?: React.ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  pending?: boolean;
  tone?: "danger" | "primary";
  /** Element to focus after the dialog closes (browsers like Safari do not focus clicked buttons). */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) {
      dialog.close();
      returnFocusRef?.current?.focus();
    }
  }, [open, returnFocusRef]);

  const danger = tone === "danger";

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      // Escape key: the browser fires "cancel" first; keep the dialog open while working.
      onCancel={(e) => {
        e.preventDefault();
        if (!pending) onClose();
      }}
      // A click on the backdrop lands on the <dialog> element itself.
      onClick={(e) => {
        if (e.target === e.currentTarget && !pending) onClose();
      }}
      className="fixed inset-0 m-auto h-fit max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-card border border-[var(--ui-border)] bg-[var(--ui-surface)] p-0 text-left text-[var(--ui-text)] shadow-elevated backdrop:bg-slate-950/50 backdrop:backdrop-blur-[2px]"
    >
      <div className="flex gap-4 p-5 sm:p-6">
        <span
          aria-hidden="true"
          className={`flex size-10 shrink-0 items-center justify-center rounded-full ${
            danger
              ? "bg-red-50 text-red-600 dark:bg-red-950/70 dark:text-red-300"
              : "bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300"
          }`}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.9}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-5"
          >
            {danger ? (
              <path d="M12 9v4m0 3.5h.01M10.3 3.9 2.6 17.2A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.8L13.7 3.9a2 2 0 0 0-3.4 0Z" />
            ) : (
              <path d="M12 16v-4m0-3.5h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
            )}
          </svg>
        </span>
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="text-base font-semibold text-[var(--ui-text)]">
            {title}
          </h2>
          <div id={descriptionId} className="mt-1.5 text-sm text-[var(--ui-text-muted)]">
            {description}
          </div>
          {children && <div className="mt-4">{children}</div>}
        </div>
      </div>
      <div className="flex flex-col-reverse gap-2 border-t border-[var(--ui-border)] bg-[var(--ui-surface-muted)] px-5 py-4 sm:flex-row sm:justify-end sm:px-6">
        <button
          type="button"
          // Cancel gets focus first, so a stray Enter never confirms a destructive action.
          autoFocus
          disabled={pending}
          onClick={onClose}
          className="ui-btn ui-btn-secondary disabled:cursor-not-allowed disabled:opacity-60"
        >
          Cancel
        </button>
        <button
          type="submit"
          form={formId}
          disabled={pending}
          aria-busy={pending || undefined}
          className={`ui-btn disabled:cursor-not-allowed disabled:opacity-70 ${
            danger
              ? "bg-red-600 text-white hover:bg-red-700 focus-visible:outline-red-600 dark:bg-red-600 dark:hover:bg-red-500"
              : "ui-btn-primary"
          }`}
        >
          {pending && (
            <span
              aria-hidden="true"
              className="size-4 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
            />
          )}
          {pending ? (pendingLabel ?? confirmLabel) : confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
