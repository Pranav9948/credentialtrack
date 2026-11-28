"use client";

import { useActionState } from "react";
import { acceptInvitationAction, type AcceptState } from "@/app/orgs/invitation-actions";

const idle: AcceptState = { status: "idle" };

export function AcceptInvitationButton({ invitationId }: { invitationId: string }) {
  const [state, action, pending] = useActionState(
    acceptInvitationAction.bind(null, invitationId),
    idle,
  );
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
      >
        {pending ? "Joining…" : "Accept"}
      </button>
      {state.message && <p className="text-sm text-red-600">{state.message}</p>}
    </form>
  );
}
