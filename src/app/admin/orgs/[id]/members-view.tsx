import Link from "next/link";
import type { AdminOrgDetail } from "@/server/admin/organizations";
import { Avatar } from "@/components/avatar";
import { MemberStatusBadge, RoleBadge, StatusBadge } from "@/components/badges";

/**
 * Presentational, read-only view of one organization's members for Platform Admins.
 * The admin check and the audited data load stay in page.tsx; this file only renders.
 * There are deliberately no edit or remove actions here.
 */
export function AdminOrgMembersView({ detail }: { detail: AdminOrgDetail }) {
  const { org, members } = detail;
  const disabled = members.filter((m) => m.status === "disabled").length;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-4">
        <nav aria-label="Breadcrumb">
          <ol className="flex flex-wrap items-center gap-1.5 text-sm text-[var(--ui-text-subtle)]">
            <li>
              <Link
                href="/admin"
                className="inline-flex min-h-9 items-center gap-1 rounded-control font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text)] hover:underline"
              >
                <span aria-hidden="true">←</span> Platform admin
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li aria-current="page" className="max-w-[60vw] truncate sm:max-w-md">
              {org.name}
            </li>
          </ol>
        </nav>

        <div className="flex flex-col gap-3">
          <p className="text-xs font-semibold tracking-wider text-brand-700 uppercase dark:text-brand-300">
            Organization members
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)] sm:text-3xl">
              {org.name}
            </h1>
            <StatusBadge status={org.status} />
          </div>
          <p className="font-mono text-sm break-all text-[var(--ui-text-muted)]">/org/{org.slug}</p>
        </div>

        <p className="flex items-start gap-3 rounded-control border border-sky-200 bg-sky-50 px-3.5 py-3 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950/50 dark:text-sky-100">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.9}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0"
          >
            <path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6L12 3Z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          <span>
            <strong className="font-semibold">Read-only.</strong> This view is recorded in the
            organization&apos;s audit log.
          </span>
        </p>
      </header>

      <section aria-labelledby="org-details-title" className="ui-card">
        <h2
          id="org-details-title"
          className="border-b border-[var(--ui-border)] px-5 py-4 text-base font-semibold text-[var(--ui-text)] sm:px-6"
        >
          Organization details
        </h2>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-5 px-5 py-5 sm:grid-cols-2 sm:px-6 lg:grid-cols-4">
          <Detail label="Name">
            <span className="break-words">{org.name}</span>
          </Detail>
          <Detail label="URL">
            <span className="font-mono break-all">/org/{org.slug}</span>
          </Detail>
          <Detail label="Status">
            <StatusBadge status={org.status} />
          </Detail>
          <Detail label="Members">
            <span className="tabular-nums">
              {members.length}
              {disabled > 0 && (
                <span className="text-[var(--ui-text-subtle)]"> ({disabled} disabled)</span>
              )}
            </span>
          </Detail>
        </dl>
      </section>

      <section aria-labelledby="members-title" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="members-title" className="text-lg font-semibold text-[var(--ui-text)]">
            Members ({members.length})
          </h2>
          {members.length > 0 && (
            <p className="text-sm text-[var(--ui-text-subtle)]">Sorted by role, then name</p>
          )}
        </div>

        {members.length === 0 ? (
          <div className="ui-card flex flex-col items-center gap-3 px-6 py-14 text-center">
            <span
              aria-hidden="true"
              className="flex size-12 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.75}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-6"
              >
                <path d="M16 20v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 18.5V20" />
                <circle cx="10" cy="8" r="3.5" />
                <path d="M19 8v6m3-3h-6" />
              </svg>
            </span>
            <p className="font-medium text-[var(--ui-text)]">No members yet</p>
            <p className="max-w-md text-sm text-[var(--ui-text-muted)]">
              No members yet. If you created it for a provider, the owner invitation may still be
              open.
            </p>
          </div>
        ) : (
          <div className="ui-card overflow-hidden">
            <table className="w-full border-collapse text-sm">
              <thead className="hidden border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-left text-xs font-medium tracking-wide text-[var(--ui-text-subtle)] uppercase md:table-header-group">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Member
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Role
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ui-border)]">
                {members.map((m) => (
                  <tr key={m.userId} className="block px-4 py-4 sm:px-5 md:table-row md:p-0">
                    <td className="block md:table-cell md:px-5 md:py-3.5">
                      <div className="flex min-w-0 items-center gap-3">
                        <Avatar name={m.name} fallback={m.email} />
                        <div className="min-w-0">
                          <p className="font-medium break-words text-[var(--ui-text)]">
                            {m.name || "(no name)"}
                          </p>
                          {m.email ? (
                            <p className="break-all text-[var(--ui-text-muted)]">{m.email}</p>
                          ) : (
                            <p className="text-[var(--ui-text-subtle)] italic">
                              email not verified
                            </p>
                          )}
                        </div>
                      </div>
                    </td>
                    {/* On phones role and status sit together under the name. */}
                    <td className="mt-3 ml-12 inline-block md:mt-0 md:ml-0 md:table-cell md:px-5 md:py-3.5">
                      <span className="sr-only md:hidden">Role: </span>
                      <RoleBadge role={m.role} />
                    </td>
                    <td className="mt-3 ml-2 inline-block md:mt-0 md:ml-0 md:table-cell md:px-5 md:py-3.5">
                      <span className="sr-only md:hidden">Status: </span>
                      <MemberStatusBadge status={m.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <dt className="text-xs font-medium text-[var(--ui-text-subtle)]">{label}</dt>
      <dd className="text-sm text-[var(--ui-text)]">{children}</dd>
    </div>
  );
}

export function AdminOrgMembersSkeleton() {
  return (
    <div className="flex animate-pulse flex-col gap-8 motion-reduce:animate-none" aria-busy="true">
      <p className="sr-only">Loading…</p>
      <div className="flex flex-col gap-3">
        <div className="h-4 w-48 rounded bg-[var(--ui-border)]" />
        <div className="h-8 w-64 rounded bg-[var(--ui-border)]" />
        <div className="h-4 w-32 rounded bg-[var(--ui-border)]" />
        <div className="h-11 w-full rounded-control bg-[var(--ui-border)]" />
      </div>
      <div className="h-32 rounded-card bg-[var(--ui-border)]" />
      <div className="h-64 rounded-card bg-[var(--ui-border)]" />
    </div>
  );
}
