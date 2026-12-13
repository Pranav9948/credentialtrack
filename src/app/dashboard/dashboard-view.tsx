import Link from "next/link";
import { Avatar } from "@/components/avatar";
import { OrgList } from "@/components/org-list";
import { SectionHeader } from "@/components/page-header";
import type { MyOrganization } from "@/server/orgs/organizations";

/** Presentational part of /dashboard (data loading and the session check stay in page.tsx). */
export function DashboardView({
  name,
  email,
  orgs,
  invitations,
}: {
  name: string;
  email: string;
  orgs: MyOrganization[];
  invitations: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-10">
      <section
        aria-labelledby="welcome-title"
        className="ui-card relative overflow-hidden p-5 sm:p-7"
      >
        {/* Soft brand wash behind the welcome text (decorative). */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-br from-brand-50 via-transparent to-transparent dark:from-brand-950/60"
        />
        <div className="relative flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-4">
            <div className="hidden sm:block">
              <Avatar name={name} fallback={email} size="lg" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold tracking-wider text-brand-700 uppercase dark:text-brand-300">
                Dashboard
              </p>
              <h1
                id="welcome-title"
                className="mt-1 text-xl font-semibold tracking-tight break-words text-[var(--ui-text)] sm:text-3xl"
              >
                Welcome, {name || email}
              </h1>
              {/* The title already shows the email when there is no name. */}
              {name && (
                <p className="mt-1 text-sm break-all text-[var(--ui-text-muted)]">{email}</p>
              )}
            </div>
          </div>
          <Link
            href="/profile"
            className="ui-btn ui-btn-secondary shrink-0 self-start text-sm sm:self-center"
          >
            Edit profile
          </Link>
        </div>
      </section>

      {invitations}

      <section aria-labelledby="orgs-title" className="flex flex-col gap-4">
        <SectionHeader
          id="orgs-title"
          title={orgs.length > 1 ? "Choose an organization" : "Your organization"}
          count={orgs.length > 1 ? orgs.length : undefined}
          aside={
            orgs.length > 0 && (
              <Link
                href="/orgs"
                className="rounded-control text-sm font-medium text-brand-700 hover:underline dark:text-brand-300"
              >
                View all organizations
              </Link>
            )
          }
        />
        <OrgList orgs={orgs} />
      </section>
    </div>
  );
}
