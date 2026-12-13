import { Suspense } from "react";
import { navItemsFor } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { OrgDashboardView } from "./org-dashboard-view";

export const metadata = { title: "Organization" };

/** Organization portal home (Stage 7.1): the sections this role may use. */
export default function OrgDashboardPage({ params }: PageProps<"/org/[slug]/dashboard">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton cards />}>
        <OrgDashboard params={params} />
      </Suspense>
    </main>
  );
}

async function OrgDashboard({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // The security boundary: session, membership, suspension and permission - on the server.
  const { org, role } = await requireOrgPermission(slug, "org:view", `/org/${slug}/dashboard`);
  const sections = navItemsFor(role).filter((item) => item.key !== "overview");

  return <OrgDashboardView slug={org.slug} name={org.name} role={role} sections={sections} />;
}
