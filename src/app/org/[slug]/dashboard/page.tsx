import Link from "next/link";
import { Suspense } from "react";
import { OrgNav, navItemsFor } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";

export const metadata = { title: "Organization" };

/** Organization portal home (Stage 7.1): the sections this role may use. */
export default function OrgDashboardPage({ params }: PageProps<"/org/[slug]/dashboard">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <OrgDashboard params={params} />
      </Suspense>
    </main>
  );
}

const DESCRIPTIONS: Record<string, string> = {
  programs: "Programs, cohorts, enrollments and training-hours review.",
  cohorts: "All cohorts of the organization, with status, dates, learners and trainers.",
  "my-training": "Your enrollments, and log your training hours.",
  "my-progress": "Your progress toward each program's requirements.",
  staff: "Owners, admins, coordinators and assessors: invite, change roles, remove.",
  members: "Everyone in the organization, including learners.",
  settings: "Organization name and contact details.",
};

async function OrgDashboard({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // The security boundary: session, membership, suspension and permission - on the server.
  const { org, role } = await requireOrgPermission(slug, "org:view", `/org/${slug}/dashboard`);
  const sections = navItemsFor(role).filter((item) => item.key !== "overview");

  return (
    <div className="flex flex-col gap-6">
      <OrgNav slug={org.slug} name={org.name} role={role} current="overview" />
      {sections.length === 0 ? (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Your training will appear here in a later step.
        </p>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2">
          {sections.map((item) => (
            <li key={item.key}>
              <Link
                href={`/org/${org.slug}/${item.path}`}
                className="block rounded-lg border border-zinc-200 p-4 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900"
              >
                <span className="font-medium">{item.label} →</span>
                <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
                  {DESCRIPTIONS[item.key] ?? ""}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
