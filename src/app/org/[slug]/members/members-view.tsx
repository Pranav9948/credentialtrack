import Link from "next/link";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import { MEMBER_ROLES } from "@/server/db/schema";
import type { InvitationRow, MemberRow } from "@/server/orgs/members";
import { CountPill, InviteCard, MemberTable, OpenInvitations } from "./member-ui";

const ROLE_PLURALS: Record<MemberRole, string> = {
  owner: "Owners",
  admin: "Admins",
  coordinator: "Coordinators",
  assessor: "Assessors",
  learner: "Learners",
};

/** Presentational part of /org/[slug]/members (permission check and loading stay in page.tsx). */
export function MembersView({
  slug,
  name,
  role,
  members,
  invitations,
  canManage,
  canManageOwners,
  grantableRoles,
  actingFor = [],
}: {
  slug: string;
  name: string;
  role: MemberRole;
  members: MemberRow[];
  invitations: InvitationRow[];
  canManage: boolean;
  canManageOwners: boolean;
  grantableRoles: readonly MemberRole[];
  /** Stage 13.2: members who act for integrations (shown to owners/admins only). */
  actingFor?: { userId: string; name: string; integrations: { id: string; name: string }[] }[];
}) {
  const disabled = members.filter((m) => m.status === "disabled").length;
  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={slug} name={name} role={role} current="members" />

      <div>
        <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">All members</h2>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          Everyone in this organization, staff and learners.
          {canManage && " You can't change or remove your own membership."}
          {canManage && !canManageOwners && " Only owners can change or remove owners."}
        </p>
      </div>

      {actingFor.length > 0 && (
        <div
          role="note"
          className="rounded-control border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950/60 dark:text-sky-200"
        >
          <p className="font-medium">Some members act for integrations</p>
          <p className="mt-1">
            Before removing them or changing their role below owner or admin, choose another acting
            member for the integration.
          </p>
          <ul className="mt-2 flex flex-col gap-1">
            {actingFor.map((member) => (
              <li key={member.userId}>
                {member.name}:{" "}
                {member.integrations.map((integration, index) => (
                  <span key={integration.id}>
                    {index > 0 && ", "}
                    <Link
                      href={`/org/${slug}/settings/integrations/${integration.id}`}
                      className="font-medium underline"
                    >
                      {integration.name}
                    </Link>
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* At a glance: members per role (from the list below). */}
      <ul aria-label="Members by role" className="grid grid-cols-3 gap-2 sm:gap-3 lg:grid-cols-6">
        <li className="ui-card px-3 py-2.5 sm:px-4 sm:py-3">
          <p className="text-xs text-[var(--ui-text-subtle)]">Total</p>
          <p className="mt-0.5 text-2xl font-semibold text-[var(--ui-text)] tabular-nums">
            {members.length}
          </p>
          {disabled > 0 && (
            <p className="text-xs text-[var(--ui-text-subtle)]">{disabled} disabled</p>
          )}
        </li>
        {MEMBER_ROLES.map((r) => (
          <li key={r} className="ui-card px-3 py-2.5 sm:px-4 sm:py-3">
            <p className="text-xs text-[var(--ui-text-subtle)]">{ROLE_PLURALS[r]}</p>
            <p className="mt-0.5 text-2xl font-semibold text-[var(--ui-text)] tabular-nums">
              {members.filter((m) => m.role === r).length}
            </p>
          </li>
        ))}
      </ul>

      <section aria-labelledby="members-title" className="flex flex-col gap-3">
        <h3
          id="members-title"
          className="flex items-center gap-2 text-lg font-semibold text-[var(--ui-text)]"
        >
          Members
          <CountPill>{members.length}</CountPill>
        </h3>
        <MemberTable
          slug={slug}
          members={members}
          caption="Organization members"
          canManage={canManage}
          canManageOwners={canManageOwners}
          grantableRoles={grantableRoles}
        />
      </section>

      {canManage && (
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <InviteCard slug={slug} title="Invite someone" roles={grantableRoles} />
          <OpenInvitations
            slug={slug}
            title="Open invitations"
            emptyText="No open invitations."
            invitations={invitations}
            canManageOwners={canManageOwners}
          />
        </div>
      )}
    </div>
  );
}
