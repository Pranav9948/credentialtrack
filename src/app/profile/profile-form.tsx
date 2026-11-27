"use client";

import { useActionState } from "react";
import { updateNameAction, type ProfileFormState } from "./actions";

const initialState: ProfileFormState = { status: "idle" };

export function ProfileForm({ name }: { name: string }) {
  const [state, formAction, pending] = useActionState(updateNameAction, initialState);

  return (
    <form action={formAction} className="flex flex-col gap-3">
      <label htmlFor="name" className="text-sm font-medium">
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
        className="rounded-md border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900"
      />
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          {pending ? "Saving…" : "Save"}
        </button>
        {state.message && (
          <p
            role="status"
            className={state.status === "error" ? "text-sm text-red-600" : "text-sm text-green-700"}
          >
            {state.message}
          </p>
        )}
      </div>
    </form>
  );
}
