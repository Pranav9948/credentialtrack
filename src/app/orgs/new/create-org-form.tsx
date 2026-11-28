"use client";

import { useActionState, useState } from "react";
import { createOrganizationAction, type CreateOrgState } from "./actions";

const initialState: CreateOrgState = { status: "idle" };

/** Suggests a URL from the name (convenience only - the server validates everything). */
function suggestSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

const input =
  "rounded-md border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900";

export function CreateOrgForm() {
  const [state, formAction, pending] = useActionState(createOrganizationAction, initialState);
  const [name, setName] = useState(state.values?.name ?? "");
  const [slug, setSlug] = useState(state.values?.slug ?? "");
  const [slugEdited, setSlugEdited] = useState(false);

  return (
    <form action={formAction} className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <label htmlFor="name" className="text-sm font-medium">
          Organization name
        </label>
        <input
          id="name"
          name="name"
          required
          maxLength={100}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (!slugEdited) setSlug(suggestSlug(e.target.value));
          }}
          aria-describedby={state.fieldErrors?.name ? "name-error" : undefined}
          className={input}
        />
        {state.fieldErrors?.name && (
          <p id="name-error" className="text-sm text-red-600">
            {state.fieldErrors.name}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="slug" className="text-sm font-medium">
          URL
        </label>
        <div className="flex items-center gap-1 text-sm">
          <span className="text-zinc-500">/org/</span>
          <input
            id="slug"
            name="slug"
            required
            minLength={3}
            maxLength={40}
            value={slug}
            onChange={(e) => {
              setSlug(e.target.value.toLowerCase());
              setSlugEdited(true);
            }}
            aria-describedby="slug-help"
            className={`${input} flex-1 font-mono`}
          />
        </div>
        <p id="slug-help" className="text-xs text-zinc-500">
          3-40 lowercase letters, numbers or hyphens.
        </p>
        {state.fieldErrors?.slug && (
          <p className="text-sm text-red-600">{state.fieldErrors.slug}</p>
        )}
      </div>

      {state.message && (
        <p role="alert" className="text-sm text-red-600">
          {state.message}
        </p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="self-start rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
      >
        {pending ? "Creating…" : "Create organization"}
      </button>
    </form>
  );
}
