"use client";

import { useActionState } from "react";
import { ActionMessage } from "./action-form";
import type { IntegrationActionState } from "./actions";
import { EVENT_OPTIONS, SCOPE_OPTIONS } from "./catalogue";

/** Create / edit form: name, API scopes and webhook event types (Stage 13.2). */
type Action = (
  state: IntegrationActionState,
  formData: FormData,
) => Promise<IntegrationActionState>;

const idle: IntegrationActionState = { status: "idle" };
const labelClass = "text-sm font-medium text-[var(--ui-text)]";
const hintClass = "text-xs text-[var(--ui-text-subtle)]";
const errorClass = "text-sm text-red-700 dark:text-red-300";

export function IntegrationForm({
  action,
  submitLabel,
  pendingLabel,
  initial,
  disabled = false,
}: {
  action: Action;
  submitLabel: string;
  pendingLabel: string;
  initial?: { name: string; scopes: readonly string[]; eventTypes: readonly string[] };
  disabled?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, idle);
  const err = (name: string) => state.fieldErrors?.[name];

  return (
    <form action={formAction} className="flex flex-col gap-5">
      <fieldset disabled={disabled} className="flex flex-col gap-5 disabled:opacity-60">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="integration-name" className={labelClass}>
            Name
          </label>
          <input
            id="integration-name"
            name="name"
            required
            maxLength={100}
            autoComplete="off"
            defaultValue={initial?.name ?? ""}
            aria-describedby={
              err("name") ? "integration-name-error integration-name-hint" : "integration-name-hint"
            }
            aria-invalid={Boolean(err("name")) || undefined}
            className="ui-input"
          />
          {err("name") && (
            <p id="integration-name-error" className={errorClass}>
              {err("name")}
            </p>
          )}
          <p id="integration-name-hint" className={hintClass}>
            For example the name of the system that connects. Up to 100 characters.
          </p>
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className={labelClass}>API scopes</legend>
          <p className={hintClass}>What the integration may do with its API credentials.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {SCOPE_OPTIONS.map((option) => (
              <label key={option.value} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  name="scopes"
                  value={option.value}
                  defaultChecked={initial?.scopes.includes(option.value)}
                  className="mt-1"
                />
                <span>
                  <span className="font-medium text-[var(--ui-text)]">{option.label}</span>{" "}
                  <code className="font-mono text-xs text-[var(--ui-text-subtle)]">
                    {option.value}
                  </code>
                  <span className={`block ${hintClass}`}>{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
          {err("scopes") && <p className={errorClass}>{err("scopes")}</p>}
        </fieldset>

        <fieldset className="flex flex-col gap-2">
          <legend className={labelClass}>Webhook event types</legend>
          <p className={hintClass}>Which events the integration may send to CredentialTrack.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {EVENT_OPTIONS.map((option) => (
              <label key={option.value} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  name="eventTypes"
                  value={option.value}
                  defaultChecked={initial?.eventTypes.includes(option.value)}
                  className="mt-1"
                />
                <span>
                  <code className="font-mono font-medium text-[var(--ui-text)]">
                    {option.label}
                  </code>
                  <span className={`block ${hintClass}`}>{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
          {err("eventTypes") && <p className={errorClass}>{err("eventTypes")}</p>}
        </fieldset>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex-1">
            <ActionMessage state={state} />
          </div>
          <button
            type="submit"
            disabled={pending || disabled}
            className="ui-btn ui-btn-primary disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending ? pendingLabel : submitLabel}
          </button>
        </div>
      </fieldset>
    </form>
  );
}
