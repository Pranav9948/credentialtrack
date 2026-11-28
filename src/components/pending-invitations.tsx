import { listMyInvitations } from "@/server/orgs/members";
import { AcceptInvitationButton } from "./accept-invitation-button";

/**
 * Open invitations for the signed-in user's VERIFIED email (nothing if unverified).
 * Shows nothing when there are none.
 */
export async function PendingInvitations({ userId }: { userId: string }) {
  const invitations = await listMyInvitations(userId);
  if (invitations.length === 0) return null;

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">Pending invitations</h2>
      <ul className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
        {invitations.map((i) => (
          <li key={i.id} className="flex items-center justify-between gap-4 p-4">
            <div>
              <p className="font-medium">{i.org.name}</p>
              <p className="text-sm text-zinc-500">
                Invited as <span className="capitalize">{i.role}</span> · expires{" "}
                {i.expiresAt.toISOString().slice(0, 10)}
              </p>
            </div>
            <AcceptInvitationButton invitationId={i.id} />
          </li>
        ))}
      </ul>
    </section>
  );
}
