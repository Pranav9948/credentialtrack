import Link from "next/link";
import type { MyOrganization } from "@/server/orgs/organizations";

const button =
  "rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300";
const secondary =
  "rounded-md border border-zinc-300 px-4 py-2 text-sm font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900";

const roleLabel: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  coordinator: "Coordinator",
  assessor: "Assessor",
  learner: "Learner",
};

/**
 * The user's organizations: 0 -> onboarding, 1 -> direct link, many -> list (picker).
 * Display only - every organization page checks access again on the server.
 */
export function OrgList({ orgs }: { orgs: MyOrganization[] }) {
  if (orgs.length === 0) {
    return (
      <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed border-zinc-300 p-6 dark:border-zinc-700">
        <h2 className="font-semibold">You are not part of an organization yet</h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Create one for your training provider, or ask an organization admin to invite you using
          your verified email address.
        </p>
        <Link href="/orgs/new" className={button}>
          Create an organization
        </Link>
      </div>
    );
  }

  if (orgs.length === 1) {
    const [org] = orgs;
    return (
      <div className="flex flex-col items-start gap-3">
        <OrgRow org={org} />
        <div className="flex gap-3">
          {org.status === "active" && (
            <Link href={`/org/${org.slug}/dashboard`} className={button}>
              Open {org.name}
            </Link>
          )}
          <Link href="/orgs/new" className={secondary}>
            Create another
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
        {orgs.map((org) => (
          <li key={org.id}>
            {org.status === "active" ? (
              <Link
                href={`/org/${org.slug}/dashboard`}
                className="block p-4 hover:bg-zinc-50 dark:hover:bg-zinc-900"
              >
                <OrgRow org={org} />
              </Link>
            ) : (
              <div className="p-4 opacity-60">
                <OrgRow org={org} />
              </div>
            )}
          </li>
        ))}
      </ul>
      <Link href="/orgs/new" className={`${secondary} self-start`}>
        Create an organization
      </Link>
    </div>
  );
}

function OrgRow({ org }: { org: MyOrganization }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <p className="font-medium">{org.name}</p>
        <p className="font-mono text-xs text-zinc-500">/org/{org.slug}</p>
      </div>
      <div className="flex items-center gap-2 text-xs">
        {org.status === "suspended" && (
          <span className="rounded bg-amber-100 px-2 py-0.5 text-amber-800">Suspended</span>
        )}
        <span className="rounded bg-zinc-100 px-2 py-0.5 dark:bg-zinc-800">
          {roleLabel[org.role]}
        </span>
      </div>
    </div>
  );
}
