"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { updateCohortAction } from "../../_training/actions";
import { FormRow, ResultMessage, idle, submitKeepingValues } from "../../_training/form-ui";

/**
 * Cohort page edit form (redesign). It calls the same Server Action as before with the same
 * fields (name, startDate, endDate); the server validates them and checks permissions exactly as
 * it did. The browser only adds conveniences: the end date cannot be picked before the start
 * date (the same rule the server enforces), typed values stay in place when the server reports a
 * problem, and unsaved edits are not lost by accident.
 */

const END_BEFORE_START = "End date cannot be before the start date.";

export function EditCohortForm({
  slug,
  cohort,
}: {
  slug: string;
  cohort: { id: string; name: string; startDate: string; endDate: string };
}) {
  const [state, formAction, pending] = useActionState(
    updateCohortAction.bind(null, slug, cohort.id),
    idle,
  );
  const formRef = useRef<HTMLFormElement>(null);
  const discardFormId = useId();
  const discardButton = useRef<HTMLButtonElement>(null);
  // Same approach as the program form: a successful save after the last edit means nothing is
  // unsaved any more (the page refreshes with the saved values).
  const [edited, setEdited] = useState({ dirty: false, at: state });
  const dirty = edited.dirty && !(state !== edited.at && state.status === "success");
  const setDirty = (value: boolean) => setEdited({ dirty: value, at: state });
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [dates, setDates] = useState({ start: cohort.startDate, end: cohort.endDate });
  const ids = { name: useId(), start: useId(), end: useId() };
  const err = (field: string) => state.fieldErrors?.[field];
  const rangeError =
    dates.start && dates.end && dates.end < dates.start ? END_BEFORE_START : undefined;

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const checkDirty = () => {
    const form = formRef.current;
    if (!form) return;
    const value = (n: string) => String(new FormData(form).get(n) ?? "");
    setDates({ start: value("startDate"), end: value("endDate") });
    setDirty(
      value("name") !== cohort.name ||
        value("startDate") !== cohort.startDate ||
        value("endDate") !== cohort.endDate,
    );
  };

  return (
    <>
      <form
        ref={formRef}
        action={formAction}
        onSubmit={(e) => submitKeepingValues(e, formAction)}
        onInput={checkDirty}
        onChange={checkDirty}
        className="flex flex-col gap-5"
      >
        <FormRow id={ids.name} label="Cohort name" error={err("name")} hint="Up to 200 characters.">
          {(p) => (
            <input
              {...p}
              name="name"
              required
              maxLength={200}
              defaultValue={cohort.name}
              autoComplete="off"
            />
          )}
        </FormRow>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
          <FormRow id={ids.start} label="Start date" error={err("startDate")}>
            {(p) => (
              <input {...p} name="startDate" type="date" required defaultValue={cohort.startDate} />
            )}
          </FormRow>
          <FormRow
            id={ids.end}
            label="End date"
            error={err("endDate") ?? rangeError}
            hint="On or after the start date."
          >
            {(p) => (
              <input
                {...p}
                name="endDate"
                type="date"
                required
                min={dates.start || undefined}
                defaultValue={cohort.endDate}
              />
            )}
          </FormRow>
        </div>

        <div aria-live="polite" className="empty:hidden">
          <ResultMessage state={state} />
        </div>

        <div className="flex flex-col-reverse gap-2 border-t border-[var(--ui-border)] pt-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
          {dirty && (
            <span className="text-xs text-[var(--ui-text-subtle)] sm:mr-auto">
              You have unsaved changes.
            </span>
          )}
          <button
            ref={discardButton}
            type="button"
            disabled={!dirty || pending}
            aria-haspopup="dialog"
            onClick={() => setConfirmDiscard(true)}
            className="ui-btn ui-btn-ghost min-h-10 text-sm disabled:cursor-not-allowed disabled:opacity-50"
          >
            Discard changes
          </button>
          <button
            type="submit"
            disabled={pending}
            className="ui-btn ui-btn-primary min-h-10 w-full text-sm disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
          >
            {pending ? "Saving…" : "Save cohort"}
          </button>
        </div>
      </form>

      <form
        id={discardFormId}
        hidden
        onSubmit={(e) => {
          e.preventDefault();
          formRef.current?.reset();
          setDirty(false);
          setDates({ start: cohort.startDate, end: cohort.endDate });
          setConfirmDiscard(false);
        }}
      />
      <ConfirmDialog
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        returnFocusRef={discardButton}
        formId={discardFormId}
        tone="danger"
        title="Discard your changes?"
        description={<p>The fields go back to the saved cohort details.</p>}
        confirmLabel="Discard changes"
      />
    </>
  );
}
