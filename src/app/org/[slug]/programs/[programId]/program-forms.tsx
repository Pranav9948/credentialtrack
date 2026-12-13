"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { createCohortAction, updateProgramAction } from "../../_training/actions";
import { FormRow, ResultMessage, idle, submitKeepingValues } from "../../_training/form-ui";

/**
 * Program page forms (redesign). They call the same Server Actions as before with the same
 * field names; the server validates and checks permissions exactly as it did. With JavaScript
 * the values typed stay in place when the server reports a problem, so each message can be shown
 * next to its field; without JavaScript the forms still submit normally.
 */

export function EditProgramForm({
  slug,
  program,
}: {
  slug: string;
  program: { id: string; name: string; code: string | null; description: string | null };
}) {
  const [state, formAction, pending] = useActionState(
    updateProgramAction.bind(null, slug, program.id),
    idle,
  );
  const formRef = useRef<HTMLFormElement>(null);
  const discardFormId = useId();
  const discardButton = useRef<HTMLButtonElement>(null);
  // `edited`: whether the fields differ from the saved program, and which save result was the
  // latest when that was checked. A successful save after the last edit means nothing is
  // unsaved any more (the page refreshes with the new values).
  const [edited, setEdited] = useState({ dirty: false, at: state });
  const dirty = edited.dirty && !(state !== edited.at && state.status === "success");
  const setDirty = (value: boolean) => setEdited({ dirty: value, at: state });
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [descriptionLength, setDescriptionLength] = useState(program.description?.length ?? 0);
  const ids = { name: useId(), code: useId(), description: useId() };
  const err = (field: string) => state.fieldErrors?.[field];

  // Warn before closing or reloading the tab with unsaved edits.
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
    setDescriptionLength(value("description").length);
    setDirty(
      value("name") !== program.name ||
        value("code") !== (program.code ?? "") ||
        value("description") !== (program.description ?? ""),
    );
  };

  return (
    <>
      <form
        ref={formRef}
        action={formAction}
        onSubmit={(e) => submitKeepingValues(e, formAction)}
        onInput={checkDirty}
        className="flex flex-col gap-5"
      >
        <FormRow
          id={ids.name}
          label="Program name"
          error={err("name")}
          hint="Up to 200 characters."
        >
          {(p) => (
            <input
              {...p}
              name="name"
              required
              maxLength={200}
              defaultValue={program.name}
              autoComplete="off"
            />
          )}
        </FormRow>
        <FormRow
          id={ids.code}
          label="Program code"
          optional
          error={err("code")}
          hint="A short reference such as BLS-01. Up to 50 characters."
        >
          {(p) => (
            <input
              {...p}
              name="code"
              maxLength={50}
              defaultValue={program.code ?? ""}
              autoComplete="off"
              className={`${p.className} font-mono`}
            />
          )}
        </FormRow>
        <FormRow
          id={ids.description}
          label="Description"
          optional
          error={err("description")}
          hint={<span className="tabular-nums">{descriptionLength} / 2000 characters</span>}
        >
          {(p) => (
            <textarea
              {...p}
              name="description"
              maxLength={2000}
              rows={4}
              defaultValue={program.description ?? ""}
              className={`${p.className} min-h-24`}
            />
          )}
        </FormRow>

        <div aria-live="polite" className="empty:hidden">
          <ResultMessage state={state} />
        </div>

        <div className="flex flex-col-reverse gap-2 border-t border-[var(--ui-border)] pt-4 sm:flex-row sm:items-center sm:justify-end">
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
            {pending ? "Saving…" : "Save program"}
          </button>
        </div>
      </form>

      {/* The discard dialog's button submits this small form, which only resets the fields. */}
      <form
        id={discardFormId}
        hidden
        onSubmit={(e) => {
          e.preventDefault();
          formRef.current?.reset();
          setDirty(false);
          setDescriptionLength(program.description?.length ?? 0);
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
        description={<p>The fields go back to the saved program details.</p>}
        confirmLabel="Discard changes"
      />
    </>
  );
}

export function CreateCohortForm({ slug, programId }: { slug: string; programId: string }) {
  const [state, formAction, pending] = useActionState(
    createCohortAction.bind(null, slug, programId),
    idle,
  );
  const formRef = useRef<HTMLFormElement>(null);
  const ids = { name: useId(), start: useId(), end: useId(), status: useId() };
  const err = (field: string) => state.fieldErrors?.[field];

  // Created: clear the form for the next cohort (on errors the values stay for fixing).
  useEffect(() => {
    if (state.status === "success") formRef.current?.reset();
  }, [state]);

  return (
    <form
      ref={formRef}
      action={formAction}
      onSubmit={(e) => submitKeepingValues(e, formAction)}
      className="flex flex-col gap-4"
    >
      <FormRow id={ids.name} label="Cohort name" error={err("name")}>
        {(p) => (
          <input
            {...p}
            name="name"
            required
            maxLength={200}
            autoComplete="off"
            placeholder="e.g. Spring 2027 intake"
          />
        )}
      </FormRow>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormRow id={ids.start} label="Start date" error={err("startDate")}>
          {(p) => <input {...p} name="startDate" type="date" required />}
        </FormRow>
        <FormRow id={ids.end} label="End date" error={err("endDate")}>
          {(p) => <input {...p} name="endDate" type="date" required />}
        </FormRow>
      </div>
      <FormRow
        id={ids.status}
        label="Starting status"
        error={err("status")}
        hint="Planned cohorts can be started later from the cohort page."
      >
        {(p) => (
          <select {...p} name="status" defaultValue="planned">
            <option value="planned">Planned</option>
            <option value="active">Active</option>
          </select>
        )}
      </FormRow>

      <div aria-live="polite" className="empty:hidden">
        <ResultMessage state={state} />
      </div>

      <div className="flex justify-end border-t border-[var(--ui-border)] pt-4">
        <button
          type="submit"
          disabled={pending}
          className="ui-btn ui-btn-primary min-h-10 w-full text-sm disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {pending ? "Creating…" : "Create cohort"}
        </button>
      </div>
    </form>
  );
}
