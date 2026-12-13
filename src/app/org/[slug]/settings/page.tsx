import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getOrgSettings } from "@/server/orgs/settings";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { SettingsView } from "./settings-view";

export const metadata = { title: "Organization settings" };

export default function OrgSettingsPage({ params }: PageProps<"/org/[slug]/settings">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading settings…" />}>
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
    <SettingsView
      slug={access.org.slug}
      name={access.org.name}
      role={access.role}
      settings={settings}
    />
  );
}
