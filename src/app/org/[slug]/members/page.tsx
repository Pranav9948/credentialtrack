import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { MEMBER_ROLES } from "@/server/db/schema";
import { listMembers, listOpenInvitations } from "@/server/orgs/members";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { MembersView } from "./members-view";

export const metadata = { title: "Members" };

export default function MembersPage({ params }: PageProps<"/org/[slug]/members">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading members…" />}>
        <Members params={params} />
      </Suspense>
    </main>
  );
}

async function Members({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // Security boundary for viewing. Each management action re-checks "members:manage".
  const access = await requireOrgPermission(slug, "members:view", `/org/${slug}/members`);
  const canManage = hasPermission(access.role, "members:manage");
  const canManageOwners = hasPermission(access.role, "members:manage-owners");
  const grantable = MEMBER_ROLES.filter((r) => canManageOwners || r !== "owner");

  const [members, invitations] = await Promise.all([
    listMembers(access),
    canManage ? listOpenInvitations(access) : Promise.resolve([]),
  ]);

  return (
    <MembersView
      slug={access.org.slug}
      name={access.org.name}
      role={access.role}
      members={members}
      invitations={invitations}
      canManage={canManage}
      canManageOwners={canManageOwners}
      grantableRoles={grantable}
    />
  );
}
