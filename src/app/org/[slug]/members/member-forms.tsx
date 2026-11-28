"use client";

import { useActionState } from "react";
import {
  changeRoleAction,
  inviteMemberAction,
  removeMemberAction,
  revokeInvitationAction,
  type MemberActionState,
} from "./actions";

const idle: MemberActionState = { status: "idle" };
const field =
  "rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";
const primary =
  "rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300";
const subtle =
  "rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-900";

function Message({ state }: { state: MemberActionState }) {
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

const label = (role: string) => role.charAt(0).toUpperCase() + role.slice(1);

/** Invite by email for an exact role. `roles` are the roles this user may grant. */
export function InviteForm({ slug, roles }: { slug: string; roles: readonly string[] }) {
  const [state, action, pending] = useActionState(inviteMemberAction.bind(null, slug), idle);
  return (
    <form action={action} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor="invite-email" className="text-sm font-medium">
            Email
          </label>
          <input
            id="invite-email"
            name="email"
            type="email"
            required
            maxLength={320}
            className={`${field} w-72`}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="invite-role" className="text-sm font-medium">
            Role
          </label>
          <select id="invite-role" name="role" defaultValue="learner" className={field}>
            {roles.map((r) => (
              <option key={r} value={r}>
                {label(r)}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" disabled={pending} className={primary}>
          {pending ? "Inviting…" : "Invite"}
        </button>
      </div>
      <Message state={state} />
    </form>
  );
}

/** Change role / remove, shown only where allowed (the server checks again). */
export function MemberActions({
  slug,
  membershipId,
  currentRole,
  roles,
}: {
  slug: string;
  membershipId: string;
  currentRole: string;
  roles: readonly string[];
}) {
  const [roleState, roleAction, rolePending] = useActionState(
    changeRoleAction.bind(null, slug, membershipId),
    idle,
  );
  const [removeState, removeAction, removePending] = useActionState(
    removeMemberAction.bind(null, slug, membershipId),
    idle,
  );
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        <form action={roleAction} className="flex items-center gap-2">
          <select name="role" defaultValue={currentRole} aria-label="Role" className={field}>
            {roles.map((r) => (
              <option key={r} value={r}>
                {label(r)}
              </option>
            ))}
          </select>
          <button type="submit" disabled={rolePending} className={subtle}>
            Save
          </button>
        </form>
        <form
          action={removeAction}
          onSubmit={(e) => {
            if (!confirm("Remove this member from the organization?")) e.preventDefault();
          }}
        >
          <button type="submit" disabled={removePending} className={`${subtle} text-red-700`}>
            Remove
          </button>
        </form>
      </div>
      <Message state={roleState.message ? roleState : removeState} />
    </div>
  );
}

export function RevokeInvitation({ slug, invitationId }: { slug: string; invitationId: string }) {
  const [state, action, pending] = useActionState(
    revokeInvitationAction.bind(null, slug, invitationId),
    idle,
  );
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <button type="submit" disabled={pending} className={subtle}>
        Revoke
      </button>
      <Message state={state} />
    </form>
  );
}
