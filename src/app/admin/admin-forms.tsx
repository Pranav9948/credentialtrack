"use client";

import { useActionState } from "react";
import { createProviderOrgAction, setOrgStatusAction, type AdminActionState } from "./actions";

const idle: AdminActionState = { status: "idle" };
const field =
  "rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";
const primary =
  "rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300";
const subtle =
  "rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-900";

function Message({ state }: { state: AdminActionState }) {
  if (!state.message) return null;
  return (
    <p
      role="status"
      className={state.status === "error" ? "text-sm text-red-600" : "text-sm text-green-700"}
    >
      {state.message}
    </p>
  );
}

export function CreateProviderOrgForm() {
  const [state, action, pending] = useActionState(createProviderOrgAction, idle);
  return (
    <form action={action} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm font-medium">
          Organization name
          <input name="name" required maxLength={100} className={`${field} w-56`} />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          URL (/org/…)
          <input
            name="slug"
            required
            minLength={3}
            maxLength={40}
            className={`${field} w-44 font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          Provider owner email
          <input
            name="ownerEmail"
            type="email"
            required
            maxLength={320}
            className={`${field} w-64`}
          />
        </label>
        <button type="submit" disabled={pending} className={primary}>
          {pending ? "Creating…" : "Create"}
        </button>
      </div>
      <Message state={state} />
    </form>
  );
}

export function StatusButton({
  organizationId,
  status,
}: {
  organizationId: string;
  status: "active" | "suspended";
}) {
  const next = status === "active" ? "suspended" : "active";
  const [state, action, pending] = useActionState(
    setOrgStatusAction.bind(null, organizationId, next),
    idle,
  );
  return (
    <form
      action={action}
      onSubmit={(e) => {
        if (
          next === "suspended" &&
          !confirm("Suspend this organization? Its members will be blocked; data is kept.")
        ) {
          e.preventDefault();
        }
      }}
      className="flex flex-col items-end gap-1"
    >
      <button type="submit" disabled={pending} className={subtle}>
        {next === "suspended" ? "Suspend" : "Reactivate"}
      </button>
      {state.status === "error" && <Message state={state} />}
    </form>
  );
}
