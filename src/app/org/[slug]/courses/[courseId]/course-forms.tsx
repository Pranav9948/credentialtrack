"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { TrainingStatusBadge } from "@/components/badges";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ActionForm, MoveButtons } from "../../_training/action-form";
import {
  createModuleAction,
  moveModuleAction,
  setModuleStatusAction,
  updateCourseAction,
  updateModuleAction,
} from "../../_training/actions";
import { FormRow, ResultMessage, idle, submitKeepingValues } from "../../_training/form-ui";

/**
 * Course page forms (redesign). They call the same Server Actions as before with the same field
 * names and limits; the server validates and checks permissions exactly as it did. With
 * JavaScript the typed values stay in place when the server reports a problem, so each message
 * can be shown next to its field; without JavaScript the forms still submit normally.
 */

const primaryButton =
  "ui-btn ui-btn-primary min-h-10 w-full text-sm disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto";
const ghostButton =
  "ui-btn ui-btn-ghost min-h-10 text-sm disabled:cursor-not-allowed disabled:opacity-50";

// ------------------------------------------------------------------------------ edit course

export function EditCourseForm({
  slug,
  course,
}: {
  slug: string;
  course: {
    id: string;
    name: string;
    code: string | null;
    description: string | null;
    isPractical: boolean;
  };
}) {
  const [state, formAction, pending] = useActionState(
    updateCourseAction.bind(null, slug, course.id),
    idle,
  );
  const formRef = useRef<HTMLFormElement>(null);
  const discardFormId = useId();
  const discardButton = useRef<HTMLButtonElement>(null);
  // Whether the fields differ from the saved course, and which save result was the latest when
  // that was checked: a successful save after the last edit means nothing is unsaved any more.
  const [edited, setEdited] = useState({ dirty: false, at: state });
  const dirty = edited.dirty && !(state !== edited.at && state.status === "success");
  const setDirty = (value: boolean) => setEdited({ dirty: value, at: state });
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [descriptionLength, setDescriptionLength] = useState(course.description?.length ?? 0);
  const ids = { name: useId(), code: useId(), description: useId(), practical: useId() };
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
      value("name") !== course.name ||
        value("code") !== (course.code ?? "") ||
        value("description") !== (course.description ?? "") ||
        (value("isPractical") === "on") !== course.isPractical,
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
        <FormRow id={ids.name} label="Course name" error={err("name")} hint="Up to 200 characters.">
          {(p) => (
            <input
              {...p}
              name="name"
              required
              maxLength={200}
              defaultValue={course.name}
              autoComplete="off"
            />
          )}
        </FormRow>
        <FormRow
          id={ids.code}
          label="Course code"
          optional
          error={err("code")}
          hint="A short reference such as IC-101. Up to 50 characters."
        >
          {(p) => (
            <input
              {...p}
              name="code"
              maxLength={50}
              defaultValue={course.code ?? ""}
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
              defaultValue={course.description ?? ""}
              className={`${p.className} min-h-24`}
            />
          )}
        </FormRow>

        <div className="flex items-start gap-3 rounded-control border border-[var(--ui-border)] p-3">
          <input
            id={ids.practical}
            type="checkbox"
            name="isPractical"
            defaultChecked={course.isPractical}
            aria-describedby={`${ids.practical}-hint`}
            className="mt-0.5 size-4 shrink-0 accent-brand-600"
          />
          <span className="flex flex-col gap-0.5">
            <label htmlFor={ids.practical} className="text-sm font-medium text-[var(--ui-text)]">
              Practical session
            </label>
            <span id={`${ids.practical}-hint`} className="text-xs text-[var(--ui-text-muted)]">
              The learner&apos;s trainer marks it complete after the practical. It is not completed
              from its materials. Leave unticked for a normal course, which completes automatically
              when the learner has finished all its materials.
            </span>
          </span>
        </div>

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
            className={ghostButton}
          >
            Discard changes
          </button>
          <button type="submit" disabled={pending} className={primaryButton}>
            {pending ? "Saving…" : "Save course"}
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
          setDescriptionLength(course.description?.length ?? 0);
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
        description={<p>The fields go back to the saved course details.</p>}
        confirmLabel="Discard changes"
      />
    </>
  );
}

// ------------------------------------------------------------------------------- add module

export function AddModuleForm({ slug, courseId }: { slug: string; courseId: string }) {
  const [state, formAction, pending] = useActionState(
    createModuleAction.bind(null, slug, courseId),
    idle,
  );
  const formRef = useRef<HTMLFormElement>(null);
  const ids = { name: useId(), description: useId() };
  const err = (field: string) => state.fieldErrors?.[field];

  // Added: clear the form for the next module (on errors the values stay for fixing).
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
      <div className="grid gap-4 sm:grid-cols-2">
        <FormRow id={ids.name} label="Module name" error={err("name")}>
          {(p) => (
            <input
              {...p}
              name="name"
              required
              maxLength={200}
              autoComplete="off"
              placeholder="e.g. Hand hygiene basics"
            />
          )}
        </FormRow>
        <FormRow id={ids.description} label="Description" optional error={err("description")}>
          {(p) => (
            <input
              {...p}
              name="description"
              maxLength={2000}
              autoComplete="off"
              placeholder="What this module covers"
            />
          )}
        </FormRow>
      </div>

      <div aria-live="polite" className="empty:hidden">
        <ResultMessage state={state} />
      </div>

      <div className="flex justify-end border-t border-[var(--ui-border)] pt-4">
        <button type="submit" disabled={pending} className={primaryButton}>
          {pending ? "Adding…" : "Add module"}
        </button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------------------ module rows

export interface ModuleRowData {
  id: string;
  name: string;
  description: string | null;
  status: string;
}

/**
 * One module of the course list. Managers get the same actions as before: move up/down, edit
 * name and description, and archive/unarchive (archiving now asks first, in a dialog).
 */
export function ModuleListItem({
  slug,
  module: m,
  position,
  isFirst,
  isLast,
  materialCount,
  canManage,
}: {
  slug: string;
  module: ModuleRowData;
  position: number;
  isFirst: boolean;
  isLast: boolean;
  materialCount: number;
  canManage: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const archived = m.status === "archived";
  const editId = useId();

  return (
    <li className="flex flex-col gap-3 px-5 py-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-xs font-semibold text-[var(--ui-text-muted)] tabular-nums ring-1 ring-[var(--ui-border)]"
          >
            {position}
          </span>
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="sr-only">Module {position}: </span>
              <span
                className={`font-medium break-words ${archived ? "text-[var(--ui-text-muted)]" : "text-[var(--ui-text)]"}`}
              >
                {m.name}
              </span>
              <TrainingStatusBadge status={m.status} />
            </p>
            {m.description ? (
              <p className="mt-1 text-sm break-words text-[var(--ui-text-muted)]">
                {m.description}
              </p>
            ) : null}
            <p className="mt-1 text-xs text-[var(--ui-text-subtle)]">
              {materialCount === 0
                ? "No materials linked"
                : `${materialCount} ${materialCount === 1 ? "material" : "materials"} linked`}
            </p>
          </div>
        </div>

        {canManage && (
          <div className="ml-10 flex flex-wrap items-center gap-2 sm:ml-0 sm:shrink-0 sm:justify-end">
            <MoveButtons
              variant="compact"
              itemName={m.name}
              up={isFirst ? undefined : moveModuleAction.bind(null, slug, m.id, "up")}
              down={isLast ? undefined : moveModuleAction.bind(null, slug, m.id, "down")}
            />
            <button
              type="button"
              aria-expanded={editing}
              aria-controls={editId}
              aria-label={`${editing ? "Close editing of" : "Edit"} ${m.name}`}
              onClick={() => setEditing((v) => !v)}
              className="ui-btn ui-btn-secondary min-h-8 px-2.5 text-xs"
            >
              {editing ? "Close" : "Edit"}
            </button>
            <ActionForm
              action={setModuleStatusAction.bind(
                null,
                slug,
                m.id,
                archived ? "active" : "archived",
              )}
              submitLabel={archived ? "Unarchive" : "Archive"}
              submitAriaLabel={`${archived ? "Unarchive" : "Archive"} ${m.name}`}
              variant={archived ? "compact" : "compactDanger"}
              className="flex flex-col items-end gap-1"
              confirm={
                archived
                  ? undefined
                  : {
                      title: `Archive “${m.name}”?`,
                      description: (
                        <p>
                          The module stays in the course for your records, but learners can no
                          longer open materials linked to it until it is unarchived.
                        </p>
                      ),
                      confirmLabel: "Archive module",
                      pendingLabel: "Archiving…",
                    }
              }
            />
          </div>
        )}
      </div>

      {canManage && editing && (
        <div
          id={editId}
          className="rounded-card border border-[var(--ui-border)] bg-[var(--ui-surface-muted)]/50 p-4 sm:ml-10"
        >
          <EditModuleForm slug={slug} module={m} onDone={() => setEditing(false)} />
        </div>
      )}
    </li>
  );
}

function EditModuleForm({
  slug,
  module: m,
  onDone,
}: {
  slug: string;
  module: ModuleRowData;
  onDone: () => void;
}) {
  const [state, formAction, pending] = useActionState(
    updateModuleAction.bind(null, slug, m.id),
    idle,
  );
  const ids = { name: useId(), description: useId() };
  const err = (field: string) => state.fieldErrors?.[field];
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  return (
    <form
      action={formAction}
      onSubmit={(e) => submitKeepingValues(e, formAction)}
      className="flex flex-col gap-4"
      aria-label={`Edit module ${m.name}`}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FormRow id={ids.name} label="Module name" error={err("name")}>
          {(p) => (
            <input
              {...p}
              ref={first}
              name="name"
              required
              maxLength={200}
              defaultValue={m.name}
              autoComplete="off"
            />
          )}
        </FormRow>
        <FormRow id={ids.description} label="Description" optional error={err("description")}>
          {(p) => (
            <input
              {...p}
              name="description"
              maxLength={2000}
              defaultValue={m.description ?? ""}
              autoComplete="off"
              placeholder="What this module covers"
            />
          )}
        </FormRow>
      </div>
      <div aria-live="polite" className="empty:hidden">
        <ResultMessage state={state} />
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <button type="button" onClick={onDone} disabled={pending} className={ghostButton}>
          Cancel
        </button>
        <button type="submit" disabled={pending} className={primaryButton}>
          {pending ? "Saving…" : "Save module"}
        </button>
      </div>
    </form>
  );
}
