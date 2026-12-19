"use client";

import { useActionState, useState } from "react";
import { ActionMessage } from "../../action-form";
import type { IntegrationActionState } from "../../actions";

/**
 * Address and events of an outgoing webhook endpoint (Stage 15.8). Controlled fields, so what was
 * typed stays after a refused save; field messages sit next to their field. Events whose scope the
 * integration lacks are shown but cannot be chosen (the server and database refuse them anyway).
 */
type Action = (
  state: IntegrationActionState,
  formData: FormData,
) => Promise<IntegrationActionState>;

export interface EventOption {
  value: string;
  label: string;
  /** The integration scope this event needs and lacks; null: available. */
  missingScope: string | null;
}

const idle: IntegrationActionState = { status: "idle" };

export function EndpointForm({
  action,
  events,
  initial,
  submitLabel,
  pendingLabel,
  resetOnSuccess = false,
}: {
  action: Action;
  events: EventOption[];
  initial: { url: string; eventTypes: string[] };
  submitLabel: string;
  pendingLabel: string;
  resetOnSuccess?: boolean;
}) {
  const [url, setUrl] = useState(initial.url);
  const [chosen, setChosen] = useState<string[]>(initial.eventTypes);
  const [state, formAction, pending] = useActionState(
    async (prev: IntegrationActionState, fd: FormData) => {
      const next = await action(prev, fd);
      if (next.status === "success" && resetOnSuccess) {
        setUrl(initial.url);
        setChosen(initial.eventTypes);
      }
      return next;
    },
    idle,
  );
  const errors = state.status === "error" ? (state.fieldErrors ?? {}) : {};

  return (
    <form action={formAction} className="flex flex-col gap-4" noValidate>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium text-[var(--ui-text)]">Address (https)</span>
        <input
          name="url"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://hooks.example.com/credentialtrack"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          aria-invalid={errors.url ? true : undefined}
          aria-describedby={errors.url ? "endpoint-url-error" : "endpoint-url-help"}
          className="ui-input w-full"
          maxLength={500}
        />
        {errors.url ? (
          <span id="endpoint-url-error" className="text-xs text-red-700 dark:text-red-300">
            {errors.url}
          </span>
        ) : (
          <span id="endpoint-url-help" className="text-xs text-[var(--ui-text-subtle)]">
            A public https:// address of the receiving system. Private, local and IP addresses are
            refused.
          </span>
        )}
      </label>

      <fieldset className="flex flex-col gap-2 text-sm">
        <legend className="mb-1 font-medium text-[var(--ui-text)]">Events</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {events.map((event) => {
            const unavailable = event.missingScope !== null;
            return (
              <label
                key={event.value}
                className={`flex items-start gap-2 ${unavailable ? "opacity-60" : ""}`}
              >
                <input
                  type="checkbox"
                  name="eventTypes"
                  value={event.value}
                  checked={chosen.includes(event.value)}
                  disabled={unavailable && !chosen.includes(event.value)}
                  onChange={(e) =>
                    setChosen((current) =>
                      e.target.checked
                        ? [...current, event.value]
                        : current.filter((v) => v !== event.value),
                    )
                  }
                  className="mt-0.5"
                />
                <span className="min-w-0">
                  <span className="text-[var(--ui-text)]">{event.label}</span>{" "}
                  <code className="font-mono text-xs break-all text-[var(--ui-text-subtle)]">
                    {event.value}
                  </code>
                  {unavailable && (
                    <span className="block text-xs text-[var(--ui-text-subtle)]">
                      Needs the {event.missingScope} scope
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
        {errors.eventTypes && (
          <span className="text-xs text-red-700 dark:text-red-300">{errors.eventTypes}</span>
        )}
      </fieldset>

      <div>
        <button
          type="submit"
          disabled={pending}
          className="ui-btn ui-btn-primary disabled:cursor-not-allowed disabled:opacity-60"
        >
          {pending ? pendingLabel : submitLabel}
        </button>
      </div>
      <ActionMessage state={state} />
    </form>
  );
}
