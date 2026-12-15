import Link from "next/link";
import { Avatar } from "@/components/avatar";
import { RoleBadge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { OrgSettings } from "@/server/orgs/settings";
import { SettingsForm } from "./settings-form";

/** Presentational part of /org/[slug]/settings (permission check and loading stay in page.tsx). */
export function SettingsView({
  slug,
  name,
  role,
  settings,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  settings: OrgSettings;
}) {
  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={slug} name={name} role={role} current="settings" />

      <div>
        <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">Settings</h2>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          The organization&apos;s name and contact details. Owners and admins can change them.
        </p>
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <SettingsForm slug={slug} settings={settings} />
        </div>

        {/* The saved values, for a quick check (updates after each save). */}
        <aside aria-labelledby="org-summary-title" className="ui-card">
          <div className="flex items-center gap-3 border-b border-[var(--ui-border)] px-5 py-4">
            <Avatar name={settings.name} shape="square" />
            <div className="min-w-0">
              <h3
                id="org-summary-title"
                className="font-semibold break-words text-[var(--ui-text)]"
              >
                {settings.name}
              </h3>
              <p className="text-xs text-[var(--ui-text-subtle)]">Saved details</p>
            </div>
          </div>
          <dl className="flex flex-col divide-y divide-[var(--ui-border)] text-sm">
            <SummaryRow label="URL">
              <code className="font-mono break-all">/org/{settings.slug}</code>
            </SummaryRow>
            <SummaryRow label="Contact email">
              {settings.contactEmail ? (
                <span className="break-all">{settings.contactEmail}</span>
              ) : (
                <NotSet />
              )}
            </SummaryRow>
            <SummaryRow label="Contact phone">
              {settings.contactPhone ? (
                <span className="tabular-nums">{settings.contactPhone}</span>
              ) : (
                <NotSet />
              )}
            </SummaryRow>
            <SummaryRow label="Your role">
              <RoleBadge role={role} />
            </SummaryRow>
          </dl>
        </aside>
      </div>

      {/* Stage 13.2: integrations (integrations:manage = owner/admin, the same people). */}
      <section
        aria-labelledby="integrations-link-title"
        className="ui-card flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6"
      >
        <div>
          <h3 id="integrations-link-title" className="font-semibold text-[var(--ui-text)]">
            Integrations
          </h3>
          <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
            Connect other systems with API credentials and webhook signing secrets.
          </p>
        </div>
        <Link
          href={`/org/${slug}/settings/integrations`}
          className="ui-btn ui-btn-secondary self-start sm:self-auto"
        >
          Manage integrations
        </Link>
      </section>
    </div>
  );
}

function SummaryRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 px-5 py-3">
      <dt className="text-xs text-[var(--ui-text-subtle)]">{label}</dt>
      <dd className="text-[var(--ui-text)]">{children}</dd>
    </div>
  );
}

function NotSet() {
  return <span className="text-[var(--ui-text-subtle)] italic">Not set</span>;
}
