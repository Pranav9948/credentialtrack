import { listMyInvitations, type MyInvitation } from "@/server/orgs/members";
import { AcceptInvitationButton } from "./accept-invitation-button";
import { Avatar } from "./avatar";
import { RoleBadge } from "./badges";
import { SectionHeader } from "./page-header";

/**
 * Open invitations for the signed-in user's VERIFIED email (nothing if unverified).
 * Shows nothing when there are none, unless `showEmpty` asks for a short note instead.
 */
export async function PendingInvitations({
  userId,
  showEmpty = false,
}: {
  userId: string;
  showEmpty?: boolean;
}) {
  const invitations = await listMyInvitations(userId);
  return <PendingInvitationsView invitations={invitations} showEmpty={showEmpty} />;
}

/** Presentational part (no data loading). */
export function PendingInvitationsView({
  invitations,
  showEmpty = false,
}: {
  invitations: MyInvitation[];
  showEmpty?: boolean;
}) {
  if (invitations.length === 0) {
    if (!showEmpty) return null;
    return (
      <section aria-labelledby="invitations-title" className="flex flex-col gap-3">
        <SectionHeader id="invitations-title" title="Pending invitations" count={0} />
        <p className="flex items-center gap-3 rounded-card border border-dashed border-[var(--ui-border-strong)] px-4 py-3.5 text-sm text-[var(--ui-text-muted)]">
          <MailIcon className="size-5 shrink-0 text-[var(--ui-text-subtle)]" />
          No pending invitations. Invitations sent to your verified email address appear here.
        </p>
      </section>
    );
  }

  return (
    <section aria-labelledby="invitations-title" className="flex flex-col gap-4">
      <SectionHeader
        id="invitations-title"
        title="Pending invitations"
        count={invitations.length}
      />
      <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {invitations.map((i) => (
          <li
            key={i.id}
            className="ui-card flex flex-col gap-4 border-brand-200 p-5 dark:border-brand-900"
          >
            <div className="flex items-start gap-3">
              <Avatar name={i.org.name} shape="square" size="md" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-brand-700 dark:text-brand-300">
                  You&apos;re invited to join
                </p>
                <h3 className="font-semibold break-words text-[var(--ui-text)]">{i.org.name}</h3>
              </div>
            </div>
            <dl className="flex flex-col gap-2 text-sm">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-[var(--ui-text-subtle)]">Invited as</dt>
                <dd>
                  <RoleBadge role={i.role} />
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-[var(--ui-text-subtle)]">Expires</dt>
                <dd className="text-[var(--ui-text-muted)] tabular-nums">
                  <time dateTime={i.expiresAt.toISOString()}>
                    {i.expiresAt.toISOString().slice(0, 10)}
                  </time>
                </dd>
              </div>
            </dl>
            <div className="mt-auto border-t border-[var(--ui-border)] pt-4">
              <AcceptInvitationButton invitationId={i.id} orgName={i.org.name} />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function MailIcon({ className }: { className?: string }) {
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
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m4 7 8 6 8-6" />
    </svg>
  );
}
