import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getStaffPageData } from "@/server/orgs/staff";
import { InviteForm, MemberActions, RevokeInvitation } from "../members/member-forms";

export const metadata = { title: "Staff" };

export default function StaffPage({ params }: PageProps<"/org/[slug]/staff">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <Staff params={params} />
      </Suspense>
    </main>
  );
}

async function Staff({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // Viewing: members:view (owner, admin, coordinator, assessor - not learners). Every action
  // re-checks members:manage on the server (the Stage 5 Server Actions).
  const access = await requireOrgPermission(slug, "members:view", `/org/${slug}/staff`);
  const data = await getStaffPageData(access);

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={access.org.slug} name={access.org.name} role={access.role} current="staff" />

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Staff</h2>
        <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {data.staff.map((m) => {
            // Mirrors the server rules (display only): no self-changes; owners only by owners.
            const editable =
              data.canManage && !m.isSelf && (data.canManageOwners || m.role !== "owner");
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
                  <p className="text-xs text-zinc-500">
                    <span className="capitalize">{m.role}</span> ·{" "}
                    {m.status === "active" ? "active" : "disabled"}
                  </p>
                </div>
                {editable && (
                  <MemberActions
                    slug={access.org.slug}
                    membershipId={m.membershipId}
                    currentRole={m.role}
                    roles={data.grantableRoles}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {data.canManage && (
        <>
          <section className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold">Invite staff</h2>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              No email is sent. The person sees the invitation after signing in with this exact,
              verified email address. Invitations expire after 14 days.
            </p>
            <InviteForm slug={access.org.slug} roles={data.invitableRoles} />
          </section>

          <section className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold">Open staff invitations</h2>
            {data.invitations.length === 0 ? (
              <p className="text-sm text-zinc-500">No open staff invitations.</p>
            ) : (
              <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
                {data.invitations.map((i) => (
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
                    {(data.canManageOwners || i.role !== "owner") && (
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
