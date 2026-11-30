"use client";

import { useActionState } from "react";
import type { OrgSettings } from "@/server/orgs/settings";
import { saveSettingsAction, type SettingsActionState } from "./actions";

const idle: SettingsActionState = { status: "idle" };
const field =
  "rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";
const primary =
  "self-start rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300";

export function SettingsForm({ slug, settings }: { slug: string; settings: OrgSettings }) {
  const [state, action, pending] = useActionState(saveSettingsAction.bind(null, slug), idle);
  const error = (name: string) =>
    state.fieldErrors?.[name] ? (
      <p className="text-sm text-red-600">{state.fieldErrors[name]}</p>
    ) : null;

  return (
    <form action={action} className="flex max-w-md flex-col gap-4">
      <div className="flex flex-col gap-1">
        <label htmlFor="name" className="text-sm font-medium">
          Organization name
        </label>
        <input
          id="name"
          name="name"
          required
          maxLength={100}
          defaultValue={settings.name}
          className={field}
        />
        {error("name")}
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium">URL</span>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          /org/{settings.slug} <span className="text-zinc-500">(can&apos;t be changed)</span>
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="contactEmail" className="text-sm font-medium">
          Contact email <span className="font-normal text-zinc-500">(optional)</span>
        </label>
        <input
          id="contactEmail"
          name="contactEmail"
          type="email"
          maxLength={320}
          defaultValue={settings.contactEmail ?? ""}
          className={field}
        />
        {error("contactEmail")}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="contactPhone" className="text-sm font-medium">
          Contact phone <span className="font-normal text-zinc-500">(optional)</span>
        </label>
        <input
          id="contactPhone"
          name="contactPhone"
          type="tel"
          maxLength={30}
          defaultValue={settings.contactPhone ?? ""}
          className={field}
        />
        {error("contactPhone")}
      </div>
      <button type="submit" disabled={pending} className={primary}>
        {pending ? "Saving…" : "Save settings"}
      </button>
      {state.message && (
        <p
          role="status"
          className={state.status === "error" ? "text-sm text-red-600" : "text-sm text-green-700"}
        >
          {state.message}
        </p>
      )}
    </form>
  );
}
