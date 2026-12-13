import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getStaffPageData } from "@/server/orgs/staff";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { StaffView } from "./staff-view";

export const metadata = { title: "Staff" };

export default function StaffPage({ params }: PageProps<"/org/[slug]/staff">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton />}>
        <Staff params={params} />
      </Suspense>
    </main>
  );
}

async function Staff({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // Viewing: members:view (owner, admin, coordinator, assessor - not learners). Every action
  // re-checks members:manage on the server (the Stage 5 Server Actions).
  const access = await requireOrgPermission(slug, "members:view", `/org/${slug}/staff`);
  const data = await getStaffPageData(access);

  return <StaffView slug={access.org.slug} name={access.org.name} role={access.role} data={data} />;
}
