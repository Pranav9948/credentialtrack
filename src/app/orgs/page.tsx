import { Suspense } from "react";
import { OrgList } from "@/components/org-list";
import { PendingInvitations } from "@/components/pending-invitations";
import { requireUserSession } from "@/server/auth/current-user";
import { listMyOrganizations } from "@/server/orgs/organizations";

export const metadata = { title: "Organizations" };

export default function OrganizationsPage() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-10">
      <h1 className="mb-6 text-2xl font-semibold">Your organizations</h1>
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <Organizations />
      </Suspense>
    </main>
  );
}

async function Organizations() {
  const session = await requireUserSession("/orgs");
  const orgs = await listMyOrganizations(session.user.dbUserId);
  return (
    <div className="flex flex-col gap-8">
      <PendingInvitations userId={session.user.dbUserId} />
      <OrgList orgs={orgs} />
    </div>
  );
}
