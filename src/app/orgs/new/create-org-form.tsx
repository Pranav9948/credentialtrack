"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { createOrganizationAction, type CreateOrgState } from "./actions";

const initialState: CreateOrgState = { status: "idle" };

const NAME_MAX = 100;
const SLUG_MAX = 40;

/** Suggests a URL from the name (convenience only - the server validates everything). */
function suggestSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
}

const errorInput =
  "border-red-400 focus-visible:border-red-500 dark:border-red-700 dark:focus-visible:border-red-500";

function FieldError({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} className="text-sm text-red-700 dark:text-red-300">
      {children}
    </p>
  );
}

export function CreateOrgForm() {
  const [state, formAction, pending] = useActionState(createOrganizationAction, initialState);
  const [name, setName] = useState(state.values?.name ?? "");
  const [slug, setSlug] = useState(state.values?.slug ?? "");
  const [slugEdited, setSlugEdited] = useState(false);

  const nameError = state.fieldErrors?.name;
  const slugError = state.fieldErrors?.slug;
  const nameDescribedBy = ["name-hint", nameError ? "name-error" : ""].filter(Boolean).join(" ");
  const slugDescribedBy = ["slug-hint", slugError ? "slug-error" : ""].filter(Boolean).join(" ");

  return (
    <form action={formAction} className="flex flex-col gap-6">
      {state.message && (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-control border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200"
        >
          <span aria-hidden="true" className="mt-px font-semibold">
            !
          </span>
          <span>{state.message}</span>
        </p>
      )}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor="name" className="text-sm font-medium text-[var(--ui-text)]">
            Organization name
          </label>
          <span className="text-xs text-[var(--ui-text-subtle)] tabular-nums" aria-hidden="true">
            {name.length}/{NAME_MAX}
          </span>
        </div>
        <input
          id="name"
          name="name"
          required
          maxLength={NAME_MAX}
          autoComplete="organization"
          placeholder="Harbourview Clinical Training"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (!slugEdited) setSlug(suggestSlug(e.target.value));
          }}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameDescribedBy}
          className={`ui-input ${nameError ? errorInput : ""}`}
        />
        <p id="name-hint" className="text-xs text-[var(--ui-text-subtle)]">
          Shown to your team and printed on certificates. You can change it later in Settings.
        </p>
        {nameError && <FieldError id="name-error">{nameError}</FieldError>}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="slug" className="text-sm font-medium text-[var(--ui-text)]">
          URL
        </label>
        <div className="flex">
          <span
            aria-hidden="true"
            className="inline-flex items-center rounded-l-control border border-r-0 border-[var(--ui-border-strong)] bg-[var(--ui-surface-muted)] px-3 font-mono text-sm text-[var(--ui-text-subtle)]"
          >
            /org/
          </span>
          <input
            id="slug"
            name="slug"
            required
            minLength={3}
            maxLength={SLUG_MAX}
            autoComplete="off"
            spellCheck={false}
            placeholder="harbourview-training"
            value={slug}
            onChange={(e) => {
              setSlug(e.target.value.toLowerCase());
              setSlugEdited(true);
            }}
            aria-invalid={slugError ? true : undefined}
            aria-describedby={slugDescribedBy}
            className={`ui-input rounded-l-none font-mono ${slugError ? errorInput : ""}`}
          />
        </div>
        <p id="slug-hint" className="text-xs text-[var(--ui-text-subtle)]">
          3–{SLUG_MAX} lowercase letters, numbers or hyphens.{" "}
          <strong className="font-medium text-[var(--ui-text-muted)]">
            The URL cannot be changed later.
          </strong>
        </p>
        {slugError && <FieldError id="slug-error">{slugError}</FieldError>}
      </div>

      <div
        className="flex flex-col gap-1 rounded-control border border-dashed border-[var(--ui-border-strong)] px-3 py-2.5"
        aria-live="polite"
      >
        <span className="text-xs font-medium tracking-wide text-[var(--ui-text-subtle)] uppercase">
          Your organization&apos;s address
        </span>
        <span className="font-mono text-sm break-all text-[var(--ui-text)]">
          /org/
          <span
            className={slug ? "text-brand-700 dark:text-brand-300" : "text-[var(--ui-text-subtle)]"}
          >
            {slug || "your-url"}
          </span>
        </span>
      </div>

      <div className="flex flex-col-reverse gap-3 border-t border-[var(--ui-border)] pt-5 sm:flex-row sm:items-center sm:justify-end">
        <Link href="/orgs" className="ui-btn ui-btn-ghost">
          Cancel
        </Link>
        <button
          type="submit"
          disabled={pending}
          className="ui-btn ui-btn-primary disabled:cursor-not-allowed disabled:opacity-60"
        >
          {pending ? "Creating…" : "Create organization"}
        </button>
      </div>
    </form>
  );
}
