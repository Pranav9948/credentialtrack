"use client";

import { useActionState } from "react";
import type { OrgSettings } from "@/server/orgs/settings";
import { saveSettingsAction, type SettingsActionState } from "./actions";

const idle: SettingsActionState = { status: "idle" };

const labelClass = "text-sm font-medium text-[var(--ui-text)]";
const hintClass = "text-xs text-[var(--ui-text-subtle)]";
const invalidInput =
  "border-red-400 focus-visible:outline-red-500 dark:border-red-700 dark:focus-visible:outline-red-400";

/** One field: label, input, hint, and the server's message for it (linked for screen readers). */
function Field({
  id,
  label,
  optional = false,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  optional?: boolean;
  hint: string;
  error?: string;
  children: (describedBy: string, invalid: boolean) => React.ReactNode;
}) {
  const describedBy = error ? `${id}-error ${id}-hint` : `${id}-hint`;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className={labelClass}>
        {label}{" "}
        {optional && <span className="font-normal text-[var(--ui-text-subtle)]">(optional)</span>}
      </label>
      {children(describedBy, Boolean(error))}
      {error && (
        <p id={`${id}-error`} className="text-sm text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
      <p id={`${id}-hint`} className={hintClass}>
        {hint}
      </p>
    </div>
  );
}

export function SettingsForm({ slug, settings }: { slug: string; settings: OrgSettings }) {
  const [state, action, pending] = useActionState(saveSettingsAction.bind(null, slug), idle);
  const err = (name: string) => state.fieldErrors?.[name];

  return (
    <form action={action} aria-labelledby="settings-form-title" className="ui-card">
      <div className="border-b border-[var(--ui-border)] px-5 py-4 sm:px-6">
        <h3 id="settings-form-title" className="font-semibold text-[var(--ui-text)]">
          Organization profile
        </h3>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          How your organization appears to its members.
        </p>
      </div>

      <div className="flex flex-col gap-6 px-5 py-5 sm:px-6">
        <Field
          id="name"
          label="Organization name"
          hint="Shown to members across CredentialTrack. Up to 100 characters."
          error={err("name")}
        >
          {(describedBy, invalid) => (
            <input
              id="name"
              name="name"
              required
              maxLength={100}
              autoComplete="organization"
              defaultValue={settings.name}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              className={`ui-input ${invalid ? invalidInput : ""}`}
            />
          )}
        </Field>

        <div className="flex flex-col gap-1.5">
          <span className={labelClass}>Organization URL</span>
          <div className="flex min-h-11 flex-wrap items-center gap-2 rounded-control border border-dashed border-[var(--ui-border)] bg-[var(--ui-surface-muted)] px-3 py-2 text-sm">
            <code className="font-mono break-all text-[var(--ui-text-muted)]">
              /org/{settings.slug}
            </code>
          </div>
          <p className={hintClass}>The web address can&apos;t be changed.</p>
        </div>
      </div>

      <div className="border-t border-[var(--ui-border)] px-5 py-4 sm:px-6">
        <h3 className="font-semibold text-[var(--ui-text)]">Contact details</h3>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          Who members can contact about training at this organization.
        </p>
      </div>

      <div className="grid gap-6 px-5 pb-6 sm:px-6 md:grid-cols-2">
        <Field
          id="contactEmail"
          label="Contact email"
          optional
          hint="Leave empty to remove it."
          error={err("contactEmail")}
        >
          {(describedBy, invalid) => (
            <input
              id="contactEmail"
              name="contactEmail"
              type="email"
              maxLength={320}
              autoComplete="email"
              placeholder="training@example.com"
              defaultValue={settings.contactEmail ?? ""}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              className={`ui-input ${invalid ? invalidInput : ""}`}
            />
          )}
        </Field>
        <Field
          id="contactPhone"
          label="Contact phone"
          optional
          hint="Digits, spaces, +, - and brackets; at least 6 digits."
          error={err("contactPhone")}
        >
          {(describedBy, invalid) => (
            <input
              id="contactPhone"
              name="contactPhone"
              type="tel"
              maxLength={30}
              autoComplete="tel"
              placeholder="+1 555 010 0100"
              defaultValue={settings.contactPhone ?? ""}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              className={`ui-input ${invalid ? invalidInput : ""}`}
            />
          )}
        </Field>
      </div>

      <div className="flex flex-col-reverse gap-3 rounded-b-card border-t border-[var(--ui-border)] bg-[var(--ui-surface-muted)] px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="flex-1 empty:hidden sm:empty:block" aria-live="polite">
          {state.message && (
            <p
              role="status"
              className={`flex items-start gap-2 rounded-control border px-3 py-2 text-sm ${
                state.status === "error"
                  ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200"
                  : "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200"
              }`}
            >
              <span aria-hidden="true" className="font-semibold">
                {state.status === "error" ? "!" : "✓"}
              </span>
              <span>{state.message}</span>
            </p>
          )}
        </div>
        <button
          type="submit"
          disabled={pending}
          className="ui-btn ui-btn-primary w-full disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {pending ? "Saving…" : "Save settings"}
        </button>
      </div>
    </form>
  );
}
