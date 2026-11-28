import Link from "next/link";
import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { permissionsOf } from "@/server/authz/permissions";

export const metadata = { title: "Organization" };

export default function OrgDashboardPage({ params }: PageProps<"/org/[slug]/dashboard">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <OrgDashboard params={params} />
      </Suspense>
    </main>
  );
}

async function OrgDashboard({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // The security boundary: session, membership, suspension and permission - on the server.
  const { org, role } = await requireOrgPermission(slug, "org:view", `/org/${slug}/dashboard`);
  const canViewMembers = permissionsOf(role).includes("members:view");

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link href="/orgs" className="text-sm text-zinc-500 hover:underline">
          ← Organizations
        </Link>
        <h1 className="mt-2 text-2xl font-semibold">{org.name}</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Your role: <span className="font-medium capitalize">{role}</span>
        </p>
      </div>
      {canViewMembers && (
        <nav className="flex gap-4 text-sm">
          <Link href={`/org/${org.slug}/members`} className="font-medium hover:underline">
            Members →
          </Link>
        </nav>
      )}
      <div className="rounded-lg border border-zinc-200 p-6 text-sm text-zinc-600 dark:border-zinc-800 dark:text-zinc-400">
        <p>Programs, cohorts, training hours and certificates will appear here in later stages.</p>
      </div>
    </div>
  );
}
