"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  changeRoleAction,
  inviteMemberAction,
  removeMemberAction,
  revokeInvitationAction,
  type MemberActionState,
} from "./actions";

/**
 * Member management forms, shared by the All members and Staff pages. They only call the
 * Stage 5 Server Actions; every action re-checks members:manage and the owner / no-self-change
 * rules on the server, so what is shown here is for display only.
 */

const idle: MemberActionState = { status: "idle" };
const label = (role: string) => role.charAt(0).toUpperCase() + role.slice(1);

/** What each role can do (mirrors the permission matrix in server/authz/permissions.ts). */
const ROLE_HINTS: Record<string, string> = {
  owner: "Everything, including managing other owners and deleting the organization.",
  admin: "Settings, staff, training, reports and the audit log. Cannot manage owners.",
  coordinator: "Programs, cohorts, enrollments, certificates and reports. Can also assess.",
  assessor: "Records assessment results and practicals once learners finish their courses.",
  learner: "Takes training and sees only their own records.",
};

function Message({ state, compact = false }: { state: MemberActionState; compact?: boolean }) {
  if (!state.message) return null;
  const error = state.status === "error";
  return (
    <p
      role="status"
      className={
        compact
          ? `text-xs ${error ? "text-red-700 dark:text-red-300" : "text-emerald-700 dark:text-emerald-300"}`
          : `flex items-start gap-2 rounded-control border px-3 py-2 text-sm ${
              error
                ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200"
                : "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200"
            }`
      }
    >
      {!compact && (
        <span aria-hidden="true" className="font-semibold">
          {error ? "!" : "✓"}
        </span>
      )}
      <span>{state.message}</span>
    </p>
  );
}

/**
 * Duplicate-submit guard for a confirmed form: `pending` only turns true on the next render, so
 * a fast second click could otherwise submit twice. Closes the dialog when the action finishes.
 */
function useConfirmedSubmit(pending: boolean) {
  const [confirming, setConfirming] = useState(false);
  const submitting = useRef(false);
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !pending) {
      submitting.current = false;
      setConfirming(false);
    }
    wasPending.current = pending;
  }, [pending]);
  const onSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    if (submitting.current || pending) {
      e.preventDefault();
      return;
    }
    submitting.current = true;
  };
  return { confirming, setConfirming, onSubmit };
}

/** Invite by email for an exact role. `roles` are the roles this user may grant. */
export function InviteForm({ slug, roles }: { slug: string; roles: readonly string[] }) {
  const [state, action, pending] = useActionState(inviteMemberAction.bind(null, slug), idle);
  // Same default as before: "learner" if offered, otherwise the browser picks the first role.
  const [role, setRole] = useState<string>(roles.includes("learner") ? "learner" : roles[0]);
  return (
    <form action={action} className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="invite-email" className="text-sm font-medium text-[var(--ui-text)]">
            Email address
          </label>
          <input
            id="invite-email"
            name="email"
            type="email"
            required
            maxLength={320}
            autoComplete="off"
            placeholder="name@example.com"
            className="ui-input"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="invite-role" className="text-sm font-medium text-[var(--ui-text)]">
            Role
          </label>
          <select
            id="invite-role"
            name="role"
            value={role}
            onChange={(e) => setRole(e.target.value)}
            aria-describedby="invite-role-hint"
            className="ui-input"
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {label(r)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <p id="invite-role-hint" className="-mt-2 text-xs text-[var(--ui-text-subtle)]">
        <span className="font-medium text-[var(--ui-text-muted)]">{label(role)}:</span>{" "}
        {ROLE_HINTS[role] ?? ""}
      </p>
      <div className="flex flex-col-reverse gap-3 border-t border-[var(--ui-border)] pt-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex-1 empty:hidden sm:empty:block" aria-live="polite">
          <Message state={state} />
        </div>
        <button
          type="submit"
          disabled={pending}
          className="ui-btn ui-btn-primary w-full disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {pending ? "Sending invitation…" : "Send invitation"}
        </button>
      </div>
    </form>
  );
}

/** Change role / remove, shown only where allowed (the server checks again). */
export function MemberActions({
  slug,
  membershipId,
  memberName,
  currentRole,
  roles,
}: {
  slug: string;
  membershipId: string;
  memberName: string;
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
  const removeFormId = useId();
  const roleId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const { confirming, setConfirming, onSubmit } = useConfirmedSubmit(removePending);

  return (
    <div className="flex flex-col gap-1.5 lg:items-end">
      <div className="flex flex-wrap items-center gap-2">
        <form action={roleAction} className="flex items-center gap-2">
          <label htmlFor={roleId} className="sr-only">
            Role for {memberName}
          </label>
          <select
            id={roleId}
            name="role"
            defaultValue={currentRole}
            className="ui-input min-h-9 w-36 py-1 text-sm"
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {label(r)}
              </option>
            ))}
          </select>
          <button
            type="submit"
            disabled={rolePending}
            className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60"
          >
            {rolePending ? "Saving…" : "Save"}
            <span className="sr-only"> role for {memberName}</span>
          </button>
        </form>
        <form id={removeFormId} action={removeAction} onSubmit={onSubmit}>
          <button
            ref={trigger}
            type="button"
            disabled={removePending}
            aria-haspopup="dialog"
            onClick={() => setConfirming(true)}
            className="ui-btn min-h-9 border-red-200 px-3 text-sm text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/50"
          >
            Remove<span className="sr-only"> {memberName}</span>
          </button>
          <ConfirmDialog
            open={confirming}
            onClose={() => setConfirming(false)}
            returnFocusRef={trigger}
            formId={removeFormId}
            tone="danger"
            title="Remove this member from the organization?"
            description={
              <p>
                <span className="font-medium text-[var(--ui-text)]">{memberName}</span> will lose
                access to this organization straight away.
              </p>
            }
            confirmLabel="Remove member"
            pendingLabel="Removing…"
            pending={removePending}
          >
            <p className="rounded-control border border-[var(--ui-border)] bg-[var(--ui-surface-muted)] p-3 text-sm text-[var(--ui-text-muted)]">
              The removal is recorded in the organization&apos;s audit log. To give them access
              again, send a new invitation.
            </p>
          </ConfirmDialog>
        </form>
      </div>
      <Message state={roleState.message ? roleState : removeState} compact />
    </div>
  );
}

/** Revoke an open invitation, after a confirmation (the server checks the rules again). */
export function RevokeInvitation({
  slug,
  invitationId,
  email,
}: {
  slug: string;
  invitationId: string;
  email: string;
}) {
  const [state, action, pending] = useActionState(
    revokeInvitationAction.bind(null, slug, invitationId),
    idle,
  );
  const formId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const { confirming, setConfirming, onSubmit } = useConfirmedSubmit(pending);
  return (
    <form
      id={formId}
      action={action}
      onSubmit={onSubmit}
      className="flex flex-col gap-1 sm:items-end"
    >
      <button
        ref={trigger}
        type="button"
        disabled={pending}
        aria-haspopup="dialog"
        onClick={() => setConfirming(true)}
        className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60"
      >
        {pending ? "Revoking…" : "Revoke"}
        <span className="sr-only"> invitation for {email}</span>
      </button>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        returnFocusRef={trigger}
        formId={formId}
        tone="danger"
        title="Revoke this invitation?"
        description={
          <p>
            <span className="font-medium break-all text-[var(--ui-text)]">{email}</span> will no
            longer be able to join with this invitation.
          </p>
        }
        confirmLabel="Revoke invitation"
        pendingLabel="Revoking…"
        pending={pending}
      >
        <p className="rounded-control border border-[var(--ui-border)] bg-[var(--ui-surface-muted)] p-3 text-sm text-[var(--ui-text-muted)]">
          You can send a new invitation at any time.
        </p>
      </ConfirmDialog>
      <Message state={state} compact />
    </form>
  );
}
