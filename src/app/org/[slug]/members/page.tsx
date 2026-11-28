import Link from "next/link";
import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { MEMBER_ROLES } from "@/server/db/schema";
import { listMembers, listOpenInvitations } from "@/server/orgs/members";
import { InviteForm, MemberActions, RevokeInvitation } from "./member-forms";

export const metadata = { title: "Members" };

export default function MembersPage({ params }: PageProps<"/org/[slug]/members">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <Members params={params} />
      </Suspense>
    </main>
  );
}

async function Members({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // Security boundary for viewing. Each management action re-checks "members:manage".
  const access = await requireOrgPermission(slug, "members:view", `/org/${slug}/members`);
  const canManage = hasPermission(access.role, "members:manage");
  const canManageOwners = hasPermission(access.role, "members:manage-owners");
  const grantable = MEMBER_ROLES.filter((r) => canManageOwners || r !== "owner");

  const [members, invitations] = await Promise.all([
    listMembers(access),
    canManage ? listOpenInvitations(access) : Promise.resolve([]),
  ]);

  return (
    <div className="flex flex-col gap-8">
      <div>
        <Link
          href={`/org/${access.org.slug}/dashboard`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← {access.org.name}
        </Link>
        <h1 className="mt-2 text-2xl font-semibold">Members</h1>
      </div>

      <section>
        <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {members.map((m) => {
            // Mirrors the server rules (display only): no self-changes; owners only by owners.
            const editable = canManage && !m.isSelf && (canManageOwners || m.role !== "owner");
            return (
              <li
                key={m.membershipId}
                className="flex flex-wrap items-center justify-between gap-4 p-4"
              >
                <div>
                  <p className="font-medium">
                    {m.name || "(no name)"}{" "}
                    {m.isSelf && <span className="text-xs text-zinc-500">(you)</span>}
                  </p>
                  <p className="text-sm text-zinc-500">{m.email ?? "email not verified"}</p>
                </div>
                {editable ? (
                  <MemberActions
                    slug={access.org.slug}
                    membershipId={m.membershipId}
                    currentRole={m.role}
                    roles={grantable}
                  />
                ) : (
                  <span className="rounded bg-zinc-100 px-2 py-0.5 text-xs capitalize dark:bg-zinc-800">
                    {m.role}
                    {m.status === "disabled" && " (disabled)"}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {canManage && (
        <>
          <section className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold">Invite someone</h2>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              No email is sent. The person sees the invitation after signing in with this exact,
              verified email address. Invitations expire after 14 days.
            </p>
            <InviteForm slug={access.org.slug} roles={grantable} />
          </section>

          <section className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold">Open invitations</h2>
            {invitations.length === 0 ? (
              <p className="text-sm text-zinc-500">No open invitations.</p>
            ) : (
              <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
                {invitations.map((i) => (
                  <li key={i.id} className="flex items-center justify-between gap-4 p-4">
                    <div>
                      <p className="font-medium">{i.email}</p>
                      <p className="text-sm text-zinc-500">
                        <span className="capitalize">{i.role}</span> ·{" "}
                        {i.expired
                          ? "expired"
                          : `expires ${i.expiresAt.toISOString().slice(0, 10)}`}
                      </p>
                    </div>
                    {(canManageOwners || i.role !== "owner") && (
                      <RevokeInvitation slug={access.org.slug} invitationId={i.id} />
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
