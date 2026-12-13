"use client";

import { useActionState } from "react";
import { acceptInvitationAction, type AcceptState } from "@/app/orgs/invitation-actions";

const idle: AcceptState = { status: "idle" };

export function AcceptInvitationButton({
  invitationId,
  orgName,
}: {
  invitationId: string;
  /** Only used to give screen-reader users a clearer button name. */
  orgName?: string;
}) {
  const [state, action, pending] = useActionState(
    acceptInvitationAction.bind(null, invitationId),
    idle,
  );
  return (
    <form action={action} className="flex flex-col gap-2">
      <button
        type="submit"
        disabled={pending}
        aria-busy={pending || undefined}
        className="ui-btn ui-btn-primary w-full disabled:cursor-not-allowed disabled:opacity-60"
      >
        {pending && (
          <span
            aria-hidden="true"
            className="size-4 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
          />
        )}
        {pending ? "Joining…" : "Accept"}
        {!pending && orgName && <span className="sr-only"> invitation to {orgName}</span>}
      </button>
      {state.message && (
        <p
          role="alert"
          className="rounded-control border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200"
        >
          {state.message}
        </p>
      )}
    </form>
  );
}
