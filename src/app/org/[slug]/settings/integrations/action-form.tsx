"use client";

import { useActionState, useState } from "react";
import type { IntegrationActionState } from "./actions";

/**
 * A small form around one integrations Server Action (Stage 13.2): hidden fields, a submit
 * button, an optional "Are you sure?" prompt, the result message and - for actions that issue a
 * credential - the one-time credential panel.
 *
 * A successful action can make its own button obsolete (a rotation is then "in progress"). Render
 * the form anyway with `available={false}`: the button goes, the result stays. Removing the whole
 * form would also remove a secret that is shown only once.
 */
type Action = (
  state: IntegrationActionState,
  formData: FormData,
) => Promise<IntegrationActionState>;

const idle: IntegrationActionState = { status: "idle" };

export function ActionForm({
  action,
  label,
  pendingLabel,
  hidden = {},
  confirmText,
  variant = "secondary",
  available = true,
  children,
}: {
  action: Action;
  label: string;
  pendingLabel: string;
  hidden?: Record<string, string>;
  confirmText?: string;
  variant?: "primary" | "secondary" | "danger";
  available?: boolean;
  children?: React.ReactNode;
}) {
  const [state, formAction, pending] = useActionState(action, idle);
  if (!available && state.status === "idle") return null;
  return (
    <div className="flex flex-col gap-2">
      {available && (
        <form
          action={formAction}
          onSubmit={(event) => {
            if (confirmText && !window.confirm(confirmText)) event.preventDefault();
          }}
          className="flex flex-wrap items-end gap-2"
        >
          {Object.entries(hidden).map(([name, value]) => (
            <input key={name} type="hidden" name={name} value={value} />
          ))}
          {children}
          <button
            type="submit"
            disabled={pending}
            className={`ui-btn ${BUTTON[variant]} disabled:cursor-not-allowed disabled:opacity-60`}
          >
            {pending ? pendingLabel : label}
          </button>
        </form>
      )}
      <ActionMessage state={state} />
      <OneTimeCredential state={state} />
    </div>
  );
}

const BUTTON = {
  primary: "ui-btn-primary",
  secondary: "ui-btn-secondary",
  danger:
    "ui-btn-secondary text-red-700 hover:text-red-800 dark:text-red-300 dark:hover:text-red-200",
} as const;

const MESSAGE = {
  error:
    "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200",
  warning:
    "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200",
  success:
    "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200",
} as const;

export function ActionMessage({ state }: { state: IntegrationActionState }) {
  return (
    <div aria-live="polite" className="empty:hidden">
      {state.message && state.status !== "idle" && (
        <p
          role="status"
          className={`flex items-start gap-2 rounded-control border px-3 py-2 text-sm ${MESSAGE[state.status]}`}
        >
          <span aria-hidden="true" className="font-semibold">
            {state.status === "success" ? "✓" : "!"}
          </span>
          <span>{state.message}</span>
        </p>
      )}
    </div>
  );
}

/**
 * Shows a newly issued credential ONCE. It exists only in this component's memory (the action's
 * response): it is not in the URL or the page data, and "I have stored it" removes it.
 */
export function OneTimeCredential({ state }: { state: IntegrationActionState }) {
  const [dismissed, setDismissed] = useState<IntegrationActionState | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const oneTime = state.oneTime;
  if (!oneTime || dismissed === state) return null;

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
    } catch {
      setCopied(null);
    }
  }

  return (
    <section
      aria-label={oneTime.title}
      className="flex flex-col gap-3 rounded-control border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
    >
      <h4 className="font-semibold">{oneTime.title}</h4>
      <p>{oneTime.note}</p>
      <dl className="flex flex-col gap-2">
        {oneTime.values.map((item) => (
          <div key={item.label} className="flex flex-col gap-1">
            <dt className="text-xs font-medium">{item.label}</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <code
                translate="no"
                className="rounded-control bg-white px-2 py-1 font-mono text-xs break-all text-[var(--ui-text)] dark:bg-black/40"
              >
                {item.value}
              </code>
              <button
                type="button"
                onClick={() => copy(item.label, item.value)}
                className="ui-btn ui-btn-secondary"
              >
                {copied === item.label ? "Copied" : "Copy"}
              </button>
            </dd>
          </div>
        ))}
      </dl>
      <div>
        <button
          type="button"
          onClick={() => {
            setDismissed(state);
            setCopied(null);
          }}
          className="ui-btn ui-btn-primary"
        >
          I have stored it
        </button>
      </div>
    </section>
  );
}
