import Link from "next/link";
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
  { key: "my-training", label: "My training", path: "my-training", permission: "records:view-own" },
  { key: "my-progress", label: "My progress", path: "my-progress", permission: "records:view-own" },
  { key: "my-hours", label: "My approved hours", path: "my-hours", permission: "records:view-own" },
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
  { key: "audit", label: "Hours audit", path: "audit/hours", permission: "audit:view" },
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
    <div className="flex flex-col gap-3">
      <div>
        <Link href="/orgs" className="text-sm text-zinc-500 hover:underline">
          ← Organizations
        </Link>
        <h1 className="mt-2 text-2xl font-semibold">{name}</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Your role: <span className="font-medium capitalize">{role}</span>
        </p>
      </div>
      <nav className="flex flex-wrap gap-4 border-b border-zinc-200 pb-2 text-sm dark:border-zinc-800">
        {navItemsFor(role).map((item) => (
          <Link
            key={item.key}
            href={`/org/${slug}/${item.path}`}
            aria-current={item.key === current ? "page" : undefined}
            className={item.key === current ? "font-semibold underline" : "hover:underline"}
          >
            {item.label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
