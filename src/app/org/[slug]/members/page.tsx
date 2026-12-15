import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { MEMBER_ROLES } from "@/server/db/schema";
import { actingIntegrationsByUser } from "@/server/integrations/admin";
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

  // Stage 13.2: who acts for an integration (must be reassigned before being removed/demoted).
  const canManageIntegrations = hasPermission(access.role, "integrations:manage");
  const [members, invitations, acting] = await Promise.all([
    listMembers(access),
    canManage ? listOpenInvitations(access) : Promise.resolve([]),
    canManageIntegrations
      ? actingIntegrationsByUser(access)
      : Promise.resolve<Awaited<ReturnType<typeof actingIntegrationsByUser>>>({}),
  ]);
  const actingFor = members
    .filter((m) => (acting[m.userId]?.length ?? 0) > 0)
    .map((m) => ({ userId: m.userId, name: m.name, integrations: acting[m.userId] }));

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
      actingFor={actingFor}
    />
  );
}
