import Link from "next/link";
import type { MyOrganization } from "@/server/orgs/organizations";
import { Avatar } from "./avatar";
import { RoleBadge, StatusBadge } from "./badges";

/**
 * The user's organizations: 0 -> onboarding, 1 -> single card with Open, many -> picker grid.
 * Display only - every organization page checks access again on the server.
 * Suspended organizations are shown but cannot be opened (same as before).
 */
export function OrgList({ orgs }: { orgs: MyOrganization[] }) {
  if (orgs.length === 0) {
    return (
      <div className="ui-card flex flex-col items-center gap-3 border-dashed px-6 py-12 text-center">
        <span
          aria-hidden="true"
          className="flex size-12 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
        >
          <BuildingIcon className="size-6" />
        </span>
        <h3 className="font-semibold text-[var(--ui-text)]">
          You are not part of an organization yet
        </h3>
        <p className="max-w-md text-sm text-[var(--ui-text-muted)]">
          Create one for your training provider, or ask an organization admin to invite you using
          your verified email address.
        </p>
        <Link href="/orgs/new" className="ui-btn ui-btn-primary mt-2">
          Create an organization
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <ul
        className={`grid gap-4 ${orgs.length === 1 ? "sm:max-w-md" : "sm:grid-cols-2 xl:grid-cols-3"}`}
      >
        {orgs.map((org) => (
          <li key={org.id}>
            <OrgCard org={org} />
          </li>
        ))}
      </ul>
      <Link href="/orgs/new" className="ui-btn ui-btn-secondary self-start text-sm">
        <span aria-hidden="true" className="text-base leading-none">
          +
        </span>
        {orgs.length === 1 ? "Create another" : "Create an organization"}
      </Link>
    </div>
  );
}

function OrgCard({ org }: { org: MyOrganization }) {
  const active = org.status === "active";
  return (
    <div
      className={`ui-card flex h-full flex-col gap-4 p-5 ${
        active ? "ui-card-interactive relative" : "bg-[var(--ui-surface-muted)]"
      }`}
    >
      <div className="flex items-start gap-3">
        <Avatar name={org.name} shape="square" size="md" />
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold break-words text-[var(--ui-text)]">{org.name}</h3>
          <p className="font-mono text-xs break-all text-[var(--ui-text-subtle)]">
            /org/{org.slug}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-[var(--ui-text-subtle)]">Your role</span>
        <RoleBadge role={org.role} />
        {!active && <StatusBadge status={org.status} />}
      </div>
      <div className="mt-auto border-t border-[var(--ui-border)] pt-4">
        {active ? (
          <Link
            href={`/org/${org.slug}/dashboard`}
            // The ::after overlay makes the whole card clickable while keeping one link.
            className="inline-flex items-center gap-1.5 rounded-control text-sm font-semibold text-brand-700 after:absolute after:inset-0 after:rounded-card hover:text-brand-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-focus)] dark:text-brand-300 dark:hover:text-brand-200"
          >
            Open <span className="sr-only">{org.name}</span>
            <span aria-hidden="true">→</span>
          </Link>
        ) : (
          <p className="text-sm text-[var(--ui-text-muted)]">
            This organization is suspended, so it cannot be opened right now.
          </p>
        )}
      </div>
    </div>
  );
}

function BuildingIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16M16 9h2a2 2 0 0 1 2 2v10M3 21h18M8 7h4M8 11h4M8 15h4" />
    </svg>
  );
}
