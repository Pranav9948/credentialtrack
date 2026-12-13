import Link from "next/link";
import type { AdminOrgRow } from "@/server/admin/organizations";
import { CreateProviderOrgForm, StatusButton } from "./admin-forms";
import { StatusBadge } from "@/components/badges";

/** Presentational view of /admin (data loading and the admin check stay in page.tsx). */
export function AdminView({ orgs }: { orgs: AdminOrgRow[] }) {
  // Summary figures are derived from the rows passed in (no extra queries).
  const suspended = orgs.filter((o) => o.status === "suspended").length;
  const members = orgs.reduce((sum, o) => sum + Number(o.memberCount), 0);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
        <p className="text-xs font-semibold tracking-wider text-brand-700 uppercase dark:text-brand-300">
          Platform administration
        </p>
        <h1 className="text-2xl font-semibold tracking-tight text-[var(--ui-text)] sm:text-3xl">
          Platform admin
        </h1>
        <p className="max-w-3xl text-sm leading-relaxed text-[var(--ui-text-muted)]">
          Manage organizations. Platform admins do not join organizations and cannot see their
          training data. Viewing a member list is recorded in that organization&apos;s audit log.
        </p>
      </header>

      <dl className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <Stat label="Organizations" value={orgs.length} />
        <Stat label="Active" value={orgs.length - suspended} tone="ok" />
        <Stat label="Suspended" value={suspended} tone={suspended > 0 ? "warn" : undefined} />
        <Stat label="Active members" value={members} />
      </dl>

      <section aria-labelledby="create-title" className="ui-card p-5 sm:p-6">
        <div className="mb-5 flex flex-col gap-1">
          <h2 id="create-title" className="text-lg font-semibold text-[var(--ui-text)]">
            Create an organization for a provider
          </h2>
          <p className="text-sm text-[var(--ui-text-muted)]">
            The provider becomes owner by accepting the invitation after signing in with this
            verified email. You will not be a member.
          </p>
        </div>
        <CreateProviderOrgForm />
      </section>

      <section aria-labelledby="orgs-title" className="flex flex-col gap-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="orgs-title" className="text-lg font-semibold text-[var(--ui-text)]">
            Organizations ({orgs.length})
          </h2>
        </div>

        {orgs.length === 0 ? (
          <div className="ui-card flex flex-col items-center gap-2 px-6 py-12 text-center">
            <p className="font-medium text-[var(--ui-text)]">No organizations yet</p>
            <p className="max-w-sm text-sm text-[var(--ui-text-muted)]">
              Create the first organization for a provider with the form above.
            </p>
          </div>
        ) : (
          <div className="ui-card overflow-hidden">
            <table className="w-full border-collapse text-sm">
              <thead className="hidden border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-left text-xs font-medium tracking-wide text-[var(--ui-text-subtle)] uppercase lg:table-header-group">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Organization
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    URL
                  </th>
                  <th scope="col" className="px-5 py-3 text-right font-medium">
                    Members
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Created
                  </th>
                  <th scope="col" className="px-5 py-3 text-right font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ui-border)]">
                {orgs.map((org) => (
                  <tr
                    key={org.id}
                    className="block p-4 transition-colors hover:bg-[var(--ui-surface-muted)]/60 lg:table-row lg:p-0"
                  >
                    <td className="block pb-2 lg:table-cell lg:px-5 lg:py-4">
                      <span className="font-medium text-[var(--ui-text)]">{org.name}</span>
                    </td>
                    <Cell label="URL">
                      <span className="font-mono text-xs break-all text-[var(--ui-text-muted)] lg:break-normal">
                        /org/{org.slug}
                      </span>
                    </Cell>
                    <Cell label="Members" numeric>
                      <span className="text-[var(--ui-text)] tabular-nums">{org.memberCount}</span>
                      <span className="sr-only">
                        {" "}
                        active member{org.memberCount === 1 ? "" : "s"}
                      </span>
                    </Cell>
                    <Cell label="Status">
                      <StatusBadge status={org.status} />
                    </Cell>
                    <Cell label="Created">
                      <time
                        dateTime={org.createdAt.toISOString()}
                        className="whitespace-nowrap text-[var(--ui-text-muted)] tabular-nums"
                      >
                        {org.createdAt.toISOString().slice(0, 10)}
                      </time>
                    </Cell>
                    <td className="block pt-3 lg:table-cell lg:px-5 lg:py-4">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-end">
                        <Link
                          href={`/admin/orgs/${org.id}`}
                          className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm"
                        >
                          Members
                        </Link>
                        <StatusButton
                          organizationId={org.id}
                          organizationName={org.name}
                          status={org.status}
                        />
                      </div>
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

/** Table cell that shows its column name as a label on small screens (stacked rows). */
function Cell({
  label,
  numeric = false,
  children,
}: {
  label: string;
  numeric?: boolean;
  children: React.ReactNode;
}) {
  return (
    <td
      className={`flex items-center justify-between gap-4 py-1 lg:table-cell lg:px-5 lg:py-4 ${
        numeric ? "lg:text-right" : ""
      }`}
    >
      <span aria-hidden="true" className="text-xs text-[var(--ui-text-subtle)] lg:hidden">
        {label}
      </span>
      <span>{children}</span>
    </td>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "ok" | "warn" }) {
  const color =
    tone === "ok"
      ? "text-emerald-700 dark:text-emerald-300"
      : tone === "warn"
        ? "text-amber-700 dark:text-amber-300"
        : "text-[var(--ui-text)]";
  return (
    <div className="ui-card px-4 py-3.5 sm:px-5 sm:py-4">
      <dt className="text-xs font-medium text-[var(--ui-text-subtle)]">{label}</dt>
      <dd className={`mt-1 text-2xl font-semibold tabular-nums ${color}`}>{value}</dd>
    </div>
  );
}

export function AdminSkeleton() {
  return (
    <div className="flex animate-pulse flex-col gap-8 motion-reduce:animate-none" aria-busy="true">
      <p className="sr-only">Loading…</p>
      <div className="flex flex-col gap-3">
        <div className="h-3 w-40 rounded bg-[var(--ui-border)]" />
        <div className="h-8 w-56 rounded bg-[var(--ui-border)]" />
        <div className="h-4 w-full max-w-2xl rounded bg-[var(--ui-border)]" />
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-20 rounded-card bg-[var(--ui-border)]" />
        ))}
      </div>
      <div className="h-56 rounded-card bg-[var(--ui-border)]" />
    </div>
  );
}
