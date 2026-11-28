import Link from "next/link";
import { Suspense } from "react";
import { listAllOrganizations } from "@/server/admin/organizations";
import { requirePlatformAdmin } from "@/server/authz/platform-admin";
import { CreateProviderOrgForm, StatusButton } from "./admin-forms";

export const metadata = { title: "Platform admin" };

export default function AdminPage() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <Admin />
      </Suspense>
    </main>
  );
}

async function Admin() {
  // Security boundary: database flag users.is_platform_admin. Non-admins get a 404.
  const admin = await requirePlatformAdmin("/admin");
  const orgs = await listAllOrganizations(admin);

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="text-2xl font-semibold">Platform admin</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Manage organizations. Platform admins do not join organizations and cannot see their
          training data. Viewing a member list is recorded in that organization&apos;s audit log.
        </p>
      </div>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Create an organization for a provider</h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          The provider becomes owner by accepting the invitation after signing in with this verified
          email. You will not be a member.
        </p>
        <CreateProviderOrgForm />
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Organizations ({orgs.length})</h2>
        <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {orgs.map((org) => (
            <li key={org.id} className="flex flex-wrap items-center justify-between gap-4 p-4">
              <div>
                <p className="font-medium">
                  {org.name}{" "}
                  {org.status === "suspended" && (
                    <span className="ml-1 rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800">
                      Suspended
                    </span>
                  )}
                </p>
                <p className="text-sm text-zinc-500">
                  <span className="font-mono">/org/{org.slug}</span> · {org.memberCount} active
                  member{org.memberCount === 1 ? "" : "s"} · created{" "}
                  {org.createdAt.toISOString().slice(0, 10)}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <Link href={`/admin/orgs/${org.id}`} className="text-sm hover:underline">
                  Members
                </Link>
                <StatusButton organizationId={org.id} status={org.status} />
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
