import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getOrgSettings } from "@/server/orgs/settings";
import { SettingsForm } from "./settings-form";

export const metadata = { title: "Organization settings" };

export default function OrgSettingsPage({ params }: PageProps<"/org/[slug]/settings">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <Settings params={params} />
      </Suspense>
    </main>
  );
}

async function Settings({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // Owners and admins only (org:update); everyone else gets the access-denied page.
  const access = await requireOrgPermission(slug, "org:update", `/org/${slug}/settings`);
  const settings = await getOrgSettings(access);

  return (
    <div className="flex flex-col gap-6">
      <OrgNav slug={access.org.slug} name={access.org.name} role={access.role} current="settings" />
      <h2 className="text-lg font-semibold">Settings</h2>
      <SettingsForm slug={access.org.slug} settings={settings} />
    </div>
  );
}
