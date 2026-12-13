import { Suspense } from "react";
import { PageSkeleton } from "@/components/page-header";
import { PendingInvitations } from "@/components/pending-invitations";
import { requireUserSession } from "@/server/auth/current-user";
import { listMyOrganizations } from "@/server/orgs/organizations";
import { DashboardView } from "./dashboard-view";

export const metadata = { title: "Dashboard" };

export default function DashboardPage() {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<PageSkeleton blocks={["h-32", "h-16", "h-48"]} />}>
        <DashboardContent />
      </Suspense>
    </main>
  );
}

async function DashboardContent() {
  const { user } = await requireUserSession("/dashboard");
  const orgs = await listMyOrganizations(user.dbUserId);

  return (
    <DashboardView
      name={user.name}
      email={user.email}
      orgs={orgs}
      invitations={<PendingInvitations userId={user.dbUserId} showEmpty />}
    />
  );
}
