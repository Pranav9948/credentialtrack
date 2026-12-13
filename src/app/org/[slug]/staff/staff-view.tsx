import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { StaffPageData } from "@/server/orgs/staff";
import { CountPill, InviteCard, MemberTable, OpenInvitations } from "../members/member-ui";

/** Presentational part of /org/[slug]/staff (permission check and loading stay in page.tsx). */
export function StaffView({
  slug,
  name,
  role,
  data,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  data: StaffPageData;
}) {
  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={slug} name={name} role={role} current="staff" />

      <div>
        <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">Staff</h2>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          Owners, admins, coordinators and assessors of this organization.
          {data.canManage && !data.canManageOwners && " Only owners can change or remove owners."}
        </p>
      </div>

      <section aria-labelledby="staff-title" className="flex flex-col gap-3">
        <h3
          id="staff-title"
          className="flex items-center gap-2 text-lg font-semibold text-[var(--ui-text)]"
        >
          Team
          <CountPill>{data.staff.length}</CountPill>
        </h3>
        <MemberTable
          slug={slug}
          members={data.staff}
          caption="Staff members"
          canManage={data.canManage}
          canManageOwners={data.canManageOwners}
          grantableRoles={data.grantableRoles}
        />
      </section>

      {data.canManage && (
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <InviteCard slug={slug} title="Invite staff" roles={data.invitableRoles} />
          <OpenInvitations
            slug={slug}
            title="Open staff invitations"
            emptyText="No open staff invitations."
            invitations={data.invitations}
            canManageOwners={data.canManageOwners}
          />
        </div>
      )}
    </div>
  );
}
