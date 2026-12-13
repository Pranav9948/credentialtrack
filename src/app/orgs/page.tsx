import { Suspense } from "react";
import { OrgList } from "@/components/org-list";
import { PageHeader, PageSkeleton, SectionHeader } from "@/components/page-header";
import { PendingInvitations } from "@/components/pending-invitations";
import { requireUserSession } from "@/server/auth/current-user";
import { listMyOrganizations } from "@/server/orgs/organizations";

export const metadata = { title: "Organizations" };

export default function OrganizationsPage() {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex flex-col gap-8">
        <PageHeader
          eyebrow="Organizations"
          title="Your organizations"
          description="Open an organization to work in it. Your role decides what you can see and do there."
        />
        <Suspense fallback={<PageSkeleton blocks={["h-44"]} />}>
          <Organizations />
        </Suspense>
      </div>
    </main>
  );
}

async function Organizations() {
  const session = await requireUserSession("/orgs");
  const orgs = await listMyOrganizations(session.user.dbUserId);
  return (
    <div className="flex flex-col gap-10">
      <PendingInvitations userId={session.user.dbUserId} />
      <section aria-labelledby="org-list-title" className="flex flex-col gap-4">
        <SectionHeader id="org-list-title" title="Memberships" count={orgs.length} />
        <OrgList orgs={orgs} />
      </section>
    </div>
  );
}
