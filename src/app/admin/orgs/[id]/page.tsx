import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { viewOrganizationMembers } from "@/server/admin/organizations";
import { requirePlatformAdmin } from "@/server/authz/platform-admin";

export const metadata = { title: "Organization members (admin)" };

export default function AdminOrgPage({ params }: PageProps<"/admin/orgs/[id]">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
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

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link href="/admin" className="text-sm text-zinc-500 hover:underline">
          ← Platform admin
        </Link>
        <h1 className="mt-2 text-2xl font-semibold">{detail.org.name}</h1>
        <p className="text-sm text-zinc-500">
          <span className="font-mono">/org/{detail.org.slug}</span> ·{" "}
          <span className="capitalize">{detail.org.status}</span>
        </p>
        <p className="mt-2 text-xs text-zinc-500">
          Read-only. This view is recorded in the organization&apos;s audit log.
        </p>
      </div>
      {detail.members.length === 0 ? (
        <p className="text-sm text-zinc-500">
          No members yet. If you created it for a provider, the owner invitation may still be open.
        </p>
      ) : (
        <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {detail.members.map((m) => (
            <li key={m.userId} className="flex items-center justify-between gap-4 p-4">
              <div>
                <p className="font-medium">{m.name || "(no name)"}</p>
                <p className="text-sm text-zinc-500">{m.email ?? "email not verified"}</p>
              </div>
              <span className="rounded bg-zinc-100 px-2 py-0.5 text-xs capitalize dark:bg-zinc-800">
                {m.role}
                {m.status === "disabled" && " (disabled)"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
