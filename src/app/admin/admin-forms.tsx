"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { createProviderOrgAction, setOrgStatusAction, type AdminActionState } from "./actions";

const idle: AdminActionState = { status: "idle" };

function Message({ state, compact = false }: { state: AdminActionState; compact?: boolean }) {
  if (!state.message) return null;
  const error = state.status === "error";
  if (compact) {
    return (
      <p role="status" className="text-xs text-red-700 dark:text-red-300">
        {state.message}
      </p>
    );
  }
  return (
    <p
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
      <span>{state.message}</span>
    </p>
  );
}

function FieldLabel({ htmlFor, children }: { htmlFor: string; children: React.ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="text-sm font-medium text-[var(--ui-text)]">
      {children}
    </label>
  );
}

function Hint({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} className="text-xs text-[var(--ui-text-subtle)]">
      {children}
    </p>
  );
}

export function CreateProviderOrgForm() {
  const [state, action, pending] = useActionState(createProviderOrgAction, idle);
  return (
    <form action={action} className="flex flex-col gap-5">
      <div className="grid gap-5 md:grid-cols-2 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.3fr)]">
        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="org-name">Organization name</FieldLabel>
          <input
            id="org-name"
            name="name"
            required
            maxLength={100}
            autoComplete="organization"
            aria-describedby="org-name-hint"
            placeholder="Harbourview Clinical Training"
            className="ui-input"
          />
          <Hint id="org-name-hint">Up to 100 characters.</Hint>
        </div>

        <div className="flex flex-col gap-1.5">
          <FieldLabel htmlFor="org-slug">URL (/org/…)</FieldLabel>
          <div className="flex rounded-control shadow-none">
            <span
              aria-hidden="true"
              className="inline-flex items-center rounded-l-control border border-r-0 border-[var(--ui-border-strong)] bg-[var(--ui-surface-muted)] px-2.5 font-mono text-sm text-[var(--ui-text-subtle)]"
            >
              /org/
            </span>
            <input
              id="org-slug"
              name="slug"
              required
              minLength={3}
              maxLength={40}
              autoCapitalize="none"
              spellCheck={false}
              aria-describedby="org-slug-hint"
              placeholder="harbourview"
              className="ui-input min-w-0 rounded-l-none font-mono"
            />
          </div>
          <Hint id="org-slug-hint">
            3–40 lowercase letters, numbers or hyphens; starts and ends with a letter or number.
          </Hint>
        </div>

        <div className="flex flex-col gap-1.5 md:col-span-2 lg:col-span-1">
          <FieldLabel htmlFor="org-owner">Provider owner email</FieldLabel>
          <input
            id="org-owner"
            name="ownerEmail"
            type="email"
            required
            maxLength={320}
            autoComplete="off"
            aria-describedby="org-owner-hint"
            placeholder="owner@provider.example"
            className="ui-input"
          />
          <Hint id="org-owner-hint">They accept the owner invitation after signing in.</Hint>
        </div>
      </div>

      <div className="flex flex-col-reverse gap-3 border-t border-[var(--ui-border)] pt-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-h-5 flex-1" aria-live="polite">
          <Message state={state} />
        </div>
        <button
          type="submit"
          disabled={pending}
          className="ui-btn ui-btn-primary w-full disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {pending ? "Creating…" : "Create"}
        </button>
      </div>
    </form>
  );
}

export function StatusButton({
  organizationId,
  organizationName,
  status,
}: {
  organizationId: string;
  /** Shown in the suspend confirmation, so the admin can check they picked the right one. */
  organizationName?: string;
  status: "active" | "suspended";
}) {
  const next = status === "active" ? "suspended" : "active";
  const [state, action, pending] = useActionState(
    setOrgStatusAction.bind(null, organizationId, next),
    idle,
  );
  const suspend = next === "suspended";
  const formId = useId();
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  // Duplicate-submit guard: `pending` only turns true on the next render, so a fast double
  // click could otherwise send the action twice. Released when the action finishes.
  const submitting = useRef(false);
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !pending) {
      submitting.current = false;
      setConfirming(false); // close the dialog once the result is in (success or error)
    }
    wasPending.current = pending;
  }, [pending]);

  const label = pending
    ? suspend
      ? "Suspending…"
      : "Reactivating…"
    : suspend
      ? "Suspend"
      : "Reactivate";

  return (
    <form
      id={formId}
      action={action}
      onSubmit={(e) => {
        if (submitting.current || pending) {
          e.preventDefault();
          return;
        }
        submitting.current = true;
      }}
      className="flex flex-col items-stretch gap-1 sm:items-end"
    >
      {suspend ? (
        <>
          {/* Opens the confirmation; the dialog's "Suspend organization" button submits. */}
          <button
            ref={trigger}
            type="button"
            disabled={pending}
            aria-haspopup="dialog"
            onClick={() => setConfirming(true)}
            className="ui-btn min-h-9 border-red-200 px-3 text-sm text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/50"
          >
            {label}
          </button>
          <ConfirmDialog
            open={confirming}
            onClose={() => setConfirming(false)}
            returnFocusRef={trigger}
            formId={formId}
            tone="danger"
            title="Suspend this organization?"
            description={<p>Its members will be blocked; data is kept.</p>}
            confirmLabel="Suspend organization"
            pendingLabel="Suspending…"
            pending={pending}
          >
            <ul className="flex flex-col gap-2.5 rounded-control border border-[var(--ui-border)] bg-[var(--ui-surface-muted)] p-3.5 text-sm">
              {organizationName && (
                <li className="font-medium break-words text-[var(--ui-text)]">
                  {organizationName}
                </li>
              )}
              <DialogPoint tone="danger">
                <strong className="font-semibold text-[var(--ui-text)]">Members lose access</strong>{" "}
                to this organization straight away.
              </DialogPoint>
              <DialogPoint tone="safe">
                <strong className="font-semibold text-[var(--ui-text)]">
                  All data is preserved.
                </strong>{" "}
                Nothing is deleted, and you can reactivate the organization later.
              </DialogPoint>
            </ul>
          </ConfirmDialog>
        </>
      ) : (
        <button
          type="submit"
          disabled={pending}
          className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60"
        >
          {label}
        </button>
      )}
      {state.status === "error" && <Message state={state} compact />}
    </form>
  );
}

function DialogPoint({ tone, children }: { tone: "danger" | "safe"; children: React.ReactNode }) {
  return (
    <li className="flex gap-2.5 text-[var(--ui-text-muted)]">
      <span
        aria-hidden="true"
        className={`mt-1.5 size-2 shrink-0 rounded-full ${
          tone === "danger" ? "bg-red-500" : "bg-emerald-500"
        }`}
      />
      <span>{children}</span>
    </li>
  );
}
