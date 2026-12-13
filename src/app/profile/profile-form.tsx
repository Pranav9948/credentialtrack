"use client";

import { useActionState } from "react";
import { updateNameAction, type ProfileFormState } from "./actions";

const initialState: ProfileFormState = { status: "idle" };

export function ProfileForm({ name }: { name: string }) {
  const [state, formAction, pending] = useActionState(updateNameAction, initialState);
  const error = state.status === "error";

  return (
    <form action={formAction}>
      <div className="flex flex-col gap-1.5 px-5 py-5 sm:px-6">
        <label htmlFor="name" className="text-sm font-medium text-[var(--ui-text)]">
          Full name
        </label>
        <input
          id="name"
          name="name"
          type="text"
          required
          maxLength={100}
          autoComplete="name"
          defaultValue={name}
          aria-invalid={error || undefined}
          aria-describedby={error ? "name-hint name-message" : "name-hint"}
          className={`ui-input ${error ? "border-red-400 dark:border-red-700" : ""}`}
        />
        <p id="name-hint" className="text-xs text-[var(--ui-text-subtle)]">
          Required. Up to 100 characters.
        </p>
      </div>

      <div className="flex flex-col-reverse gap-3 rounded-b-card border-t border-[var(--ui-border)] bg-[var(--ui-surface-muted)] px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="min-h-5 flex-1" aria-live="polite">
          {state.message && (
            <p
              id="name-message"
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
          )}
        </div>
        <button
          type="submit"
          disabled={pending}
          aria-busy={pending || undefined}
          className="ui-btn ui-btn-primary w-full disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {pending && (
            <span
              aria-hidden="true"
              className="size-4 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
            />
          )}
          {pending ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}
