import { notFound } from "next/navigation";
import { Suspense } from "react";
import { viewOrganizationMembers } from "@/server/admin/organizations";
import { requirePlatformAdmin } from "@/server/authz/platform-admin";
import { AdminOrgMembersSkeleton, AdminOrgMembersView } from "./members-view";

export const metadata = { title: "Organization members (admin)" };

export default function AdminOrgPage({ params }: PageProps<"/admin/orgs/[id]">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<AdminOrgMembersSkeleton />}>
        <AdminOrg params={params} />
      </Suspense>
    </main>
  );
}

async function AdminOrg({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const admin = await requirePlatformAdmin(`/admin/orgs/${id}`);
  const detail = await viewOrganizationMembers(admin, id); // audited
  if (!detail) notFound();

  return <AdminOrgMembersView detail={detail} />;
}
