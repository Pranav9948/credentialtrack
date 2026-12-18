import Link from "next/link";
import { Suspense } from "react";
import { NotificationBell } from "@/components/notification-bell";
import { Avatar } from "@/components/avatar";
import { RoleBadge } from "@/components/badges";
import { OrgSectionIcon } from "@/components/org-section-icons";
import { permissionsOf, type MemberRole, type Permission } from "@/server/authz/permissions";

/**
 * Organization portal navigation (Stage 7). Shows only the sections the role may use - the
 * pages themselves still check permissions on the server. Later steps add their sections here.
 */
export interface OrgNavItem {
  key: string;
  label: string;
  path: string;
  permission: Permission;
}

export const ORG_NAV_ITEMS: readonly OrgNavItem[] = [
  { key: "overview", label: "Overview", path: "dashboard", permission: "org:view" },
  { key: "programs", label: "Programs", path: "programs", permission: "programs:view" },
  { key: "cohorts", label: "Cohorts", path: "cohorts", permission: "cohorts:view" },
  // Stage 13: trainer-written assessments - requests to answer and answers to mark (owner,
  // admin, coordinator, assessor; assessors see only cohorts they actively train).
  {
    key: "assessment-requests",
    label: "Assessments",
    path: "assessment-requests",
    permission: "assessments:conduct",
  },
  // Stage 11.8: certificate expiry lists; Stage 11.10: the certificate register (owner, admin,
  // coordinator).
  {
    key: "certificates",
    label: "Certificates",
    path: "certificates",
    permission: "certificates:issue",
  },
  // Stage 12.3: the reporting dashboard (owner, admin, coordinator).
  { key: "reports", label: "Reports", path: "reports", permission: "reports:view" },
  // Stage 14.6: questions to the AI assistant (every member; the page says when it is off).
  { key: "assistant", label: "Ask the assistant", path: "assistant", permission: "org:view" },
  // Stage 14.4: which materials the AI assistant may use, and its on/off switch.
  {
    key: "assistant-materials",
    label: "AI assistant",
    path: "assistant-materials",
    permission: "assistant:review",
  },
  { key: "my-training", label: "My training", path: "my-training", permission: "records:view-own" },
  { key: "my-progress", label: "My progress", path: "my-progress", permission: "records:view-own" },
  // Stage 11.10: the learner's own certificates.
  {
    key: "my-certificates",
    label: "My certificates",
    path: "my-certificates",
    permission: "records:view-own",
  },
  // Stage 12.3: the learner's own report.
  { key: "my-report", label: "My report", path: "my-report", permission: "records:view-own" },
  { key: "staff", label: "Staff", path: "staff", permission: "members:view" },
  { key: "members", label: "All members", path: "members", permission: "members:view" },
  { key: "settings", label: "Settings", path: "settings", permission: "org:update" },
];

export function navItemsFor(role: MemberRole): OrgNavItem[] {
  const allowed = new Set(permissionsOf(role));
  return ORG_NAV_ITEMS.filter((item) => allowed.has(item.permission));
}

export function OrgNav({
  slug,
  name,
  role,
  current,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  current: string;
}) {
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-4">
        <Link
          href="/orgs"
          className="inline-flex min-h-9 items-center gap-1 self-start rounded-control text-sm font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text)] hover:underline"
        >
          <span aria-hidden="true">←</span> Organizations
        </Link>
        <div className="flex min-w-0 items-center gap-4">
          <Avatar name={name} shape="square" size="lg" />
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)] sm:text-3xl">
              {name}
            </h1>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-[var(--ui-text-muted)]">
              Your role: <RoleBadge role={role} />
            </p>
          </div>
          {/* Stage 13: in-app notifications (own, this organization). */}
          <div className="ml-auto shrink-0">
            <Suspense fallback={null}>
              <NotificationBell slug={slug} />
            </Suspense>
          </div>
        </div>
      </div>
      {/* Tabs scroll sideways on narrow screens instead of wrapping onto many lines. */}
      <nav
        aria-label="Organization"
        className="-mx-4 overflow-x-auto border-b border-[var(--ui-border)] px-4 sm:mx-0 sm:px-0"
      >
        <ul className="flex min-w-max gap-1">
          {navItemsFor(role).map((item) => {
            const active = item.key === current;
            return (
              <li key={item.key}>
                <Link
                  href={`/org/${slug}/${item.path}`}
                  aria-current={active ? "page" : undefined}
                  className={`-mb-px flex min-h-11 items-center gap-2 border-b-2 px-3 text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ui-focus)] ${
                    active
                      ? "border-brand-600 text-brand-800 dark:border-brand-400 dark:text-brand-200"
                      : "border-transparent text-[var(--ui-text-muted)] hover:border-[var(--ui-border-strong)] hover:text-[var(--ui-text)]"
                  }`}
                >
                  <OrgSectionIcon name={item.key} className="size-4 shrink-0" />
                  {item.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}
