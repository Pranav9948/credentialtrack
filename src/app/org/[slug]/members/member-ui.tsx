import { Avatar } from "@/components/avatar";
import { Badge, MemberStatusBadge, RoleBadge } from "@/components/badges";
import { OrgSectionIcon } from "@/components/org-section-icons";
import type { MemberRole } from "@/server/authz/permissions";
import type { InvitationRow, MemberRow } from "@/server/orgs/members";
import { InviteForm, MemberActions, RevokeInvitation } from "./member-forms";

/** Shared, presentational member UI for the All members and Staff pages. */

export function CountPill({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-full bg-[var(--ui-surface-muted)] px-2 py-0.5 text-xs font-medium text-[var(--ui-text-muted)] tabular-nums ring-1 ring-[var(--ui-border)]">
      {children}
    </span>
  );
}

/** A table from md up; stacked cards on phones. */
export function MemberTable({
  slug,
  members,
  caption,
  canManage,
  canManageOwners,
  grantableRoles,
}: {
  slug: string;
  members: MemberRow[];
  caption: string;
  canManage: boolean;
  canManageOwners: boolean;
  grantableRoles: readonly MemberRole[];
}) {
  return (
    <div className="ui-card overflow-hidden">
      <table className="w-full border-collapse text-left text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="hidden border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-xs tracking-wide text-[var(--ui-text-subtle)] uppercase lg:table-header-group">
          <tr>
            <th scope="col" className="px-5 py-3 font-medium">
              Member
            </th>
            <th scope="col" className="px-5 py-3 font-medium">
              Role
            </th>
            <th scope="col" className="px-5 py-3 font-medium">
              Status
            </th>
            {canManage && (
              <th scope="col" className="px-5 py-3 text-right font-medium">
                Manage
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--ui-border)]">
          {members.map((m) => {
            // Mirrors the server rules (display only): no self-changes; owners only by owners.
            const editable = canManage && !m.isSelf && (canManageOwners || m.role !== "owner");
            return (
              <tr
                key={m.membershipId}
                className="flex flex-col gap-3 p-4 sm:p-5 lg:table-row lg:p-0"
              >
                <td className="lg:px-5 lg:py-4 lg:align-middle">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar name={m.name} fallback={m.email} />
                    <div className="min-w-0">
                      <p className="font-medium break-words text-[var(--ui-text)]">
                        {m.name || "(no name)"}{" "}
                        {m.isSelf && (
                          <span className="text-xs font-normal text-[var(--ui-text-subtle)]">
                            (you)
                          </span>
                        )}
                      </p>
                      {m.email ? (
                        <p className="break-all text-[var(--ui-text-muted)]">{m.email}</p>
                      ) : (
                        <p className="text-[var(--ui-text-subtle)] italic">email not verified</p>
                      )}
                    </div>
                  </div>
                </td>
                {/* Phones: role and status side by side under the name. */}
                <td className="ml-12 inline-flex gap-2 lg:ml-0 lg:table-cell lg:px-5 lg:py-4 lg:align-middle">
                  <span className="sr-only lg:hidden">Role: </span>
                  <RoleBadge role={m.role} />
                  <span className="lg:hidden">
                    <MemberStatusBadge status={m.status} />
                  </span>
                </td>
                <td className="hidden lg:table-cell lg:px-5 lg:py-4 lg:align-middle">
                  <MemberStatusBadge status={m.status} />
                </td>
                {canManage && (
                  <td className="lg:px-5 lg:py-4 lg:text-right lg:align-middle">
                    {editable ? (
                      <MemberActions
                        slug={slug}
                        membershipId={m.membershipId}
                        memberName={m.name || m.email || "this member"}
                        currentRole={m.role}
                        roles={grantableRoles}
                      />
                    ) : (
                      <span className="ml-12 text-xs text-[var(--ui-text-subtle)] lg:ml-0">
                        {m.isSelf ? "You can't change your own role" : "Owner only"}
                      </span>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The invite card: title, the no-email explanation, then the form. */
export function InviteCard({
  slug,
  title,
  roles,
}: {
  slug: string;
  title: string;
  roles: readonly MemberRole[];
}) {
  return (
    <section aria-labelledby="invite-title" className="ui-card">
      <div className="border-b border-[var(--ui-border)] px-5 py-4">
        <h3 id="invite-title" className="font-semibold text-[var(--ui-text)]">
          {title}
        </h3>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          No email is sent. The person sees the invitation after signing in with this exact,
          verified email address. Invitations expire after 14 days.
        </p>
      </div>
      <div className="p-5">
        <InviteForm slug={slug} roles={roles} />
      </div>
    </section>
  );
}

export function OpenInvitations({
  slug,
  title,
  emptyText,
  invitations,
  canManageOwners,
}: {
  slug: string;
  title: string;
  emptyText: string;
  invitations: InvitationRow[];
  canManageOwners: boolean;
}) {
  return (
    <section aria-labelledby="invitations-title" className="flex flex-col gap-3">
      <h3
        id="invitations-title"
        className="flex items-center gap-2 text-lg font-semibold text-[var(--ui-text)]"
      >
        {title}
        <CountPill>{invitations.length}</CountPill>
      </h3>
      {invitations.length === 0 ? (
        <div className="ui-card flex flex-col items-center gap-3 border-dashed px-6 py-10 text-center">
          <span
            aria-hidden="true"
            className="flex size-11 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
          >
            <OrgSectionIcon name="staff" className="size-5" />
          </span>
          <p className="text-sm text-[var(--ui-text-muted)]">{emptyText}</p>
        </div>
      ) : (
        <ul className="ui-card divide-y divide-[var(--ui-border)] overflow-hidden">
          {invitations.map((i) => (
            <li
              key={i.id}
              className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <p className="font-medium break-all text-[var(--ui-text)]">{i.email}</p>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--ui-text-muted)]">
                  <RoleBadge role={i.role} />
                  {i.expired ? (
                    <Badge tone="warning" dot>
                      Expired
                    </Badge>
                  ) : (
                    <span className="tabular-nums">
                      Expires{" "}
                      <time dateTime={i.expiresAt.toISOString()}>
                        {i.expiresAt.toISOString().slice(0, 10)}
                      </time>
                    </span>
                  )}
                </div>
              </div>
              {(canManageOwners || i.role !== "owner") && (
                <RevokeInvitation slug={slug} invitationId={i.id} email={i.email} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
