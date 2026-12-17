import Link from "next/link";
import { after } from "next/server";
import { Suspense } from "react";
import { Badge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { cleanupOnPageView, listIntegrations } from "@/server/integrations/admin";
import { getIntegrationServices } from "@/server/integrations/config";
import { OrgPageSkeleton } from "../../_training/org-skeleton";
import { createIntegrationAction } from "./actions";
import { eventsPath } from "./events/event-format";
import { formatTime } from "./format";
import { IntegrationForm } from "./integration-form";
import { IntegrationStatusBadge, NotConfiguredNotice } from "./parts";

export const metadata = { title: "Integrations" };

export default function IntegrationsPage({
  params,
}: PageProps<"/org/[slug]/settings/integrations">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading integrations…" />}>
        <Integrations params={params} />
      </Suspense>
    </main>
  );
}

async function Integrations({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // Owners and admins only (integrations:manage); everyone else gets the access-denied page.
  const access = await requireOrgPermission(
    slug,
    "integrations:manage",
    `/org/${slug}/settings/integrations`,
  );
  const items = await listIntegrations(access);
  const configured = getIntegrationServices() !== null;
  // Finish any due credential clean-up after the page is sent (rate-limited; never throws).
  after(() => cleanupOnPageView(access));

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={access.org.slug} name={access.org.name} role={access.role} current="settings" />

      <div>
        <Link
          href={`/org/${access.org.slug}/settings`}
          className="text-sm font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text)] hover:underline"
        >
          ← Settings
        </Link>
        <h2 className="mt-2 text-xl font-semibold tracking-tight text-[var(--ui-text)]">
          Integrations
        </h2>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          Connect other systems to CredentialTrack: API credentials let them call the API, and a
          webhook signing secret lets them send events. Owners and admins manage integrations.
        </p>
        <Link
          href={eventsPath(access.org.slug)}
          className="mt-2 inline-block text-sm font-medium text-brand-700 hover:underline dark:text-brand-300"
        >
          View events →
        </Link>
      </div>

      {!configured && <NotConfiguredNotice />}

      <section aria-labelledby="integrations-list-title" className="ui-card">
        <h3
          id="integrations-list-title"
          className="border-b border-[var(--ui-border)] px-5 py-4 font-semibold text-[var(--ui-text)]"
        >
          Your integrations
        </h3>
        {items.length === 0 ? (
          <p className="px-5 py-6 text-sm text-[var(--ui-text-muted)]">No integrations yet.</p>
        ) : (
          <ul className="divide-y divide-[var(--ui-border)]">
            {items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center gap-3 px-5 py-4">
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/org/${access.org.slug}/settings/integrations/${item.id}`}
                    className="font-medium break-words text-[var(--ui-text)] hover:underline"
                  >
                    {item.name}
                  </Link>
                  <p className="text-xs text-[var(--ui-text-subtle)]">
                    Acts as {item.actingUserName ?? "an owner or admin"} · created{" "}
                    {formatTime(item.createdAt)}
                  </p>
                </div>
                <Badge tone="neutral">
                  {item.activeApiClients} API credential{item.activeApiClients === 1 ? "" : "s"}
                </Badge>
                <IntegrationStatusBadge status={item.status} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="integration-create-title" className="ui-card px-5 py-5 sm:px-6">
        <h3 id="integration-create-title" className="mb-4 font-semibold text-[var(--ui-text)]">
          New integration
        </h3>
        <IntegrationForm
          action={createIntegrationAction.bind(null, access.org.slug)}
          submitLabel="Create integration"
          pendingLabel="Creating…"
        />
      </section>
    </div>
  );
}
