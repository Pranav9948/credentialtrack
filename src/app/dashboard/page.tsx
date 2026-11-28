import { Suspense } from "react";
import { OrgList } from "@/components/org-list";
import { PendingInvitations } from "@/components/pending-invitations";
import { requireUserSession } from "@/server/auth/current-user";
import { listMyOrganizations } from "@/server/orgs/organizations";

export const metadata = { title: "Dashboard" };

export default function DashboardPage() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <DashboardContent />
      </Suspense>
    </main>
  );
}

async function DashboardContent() {
  const { user } = await requireUserSession("/dashboard");
  const orgs = await listMyOrganizations(user.dbUserId);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Welcome, {user.name || user.email}</h1>
        <p className="text-zinc-600 dark:text-zinc-400">{user.email}</p>
      </div>
      <PendingInvitations userId={user.dbUserId} />
      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">
          {orgs.length > 1 ? "Choose an organization" : "Your organization"}
        </h2>
        <OrgList orgs={orgs} />
      </section>
    </div>
  );
}
