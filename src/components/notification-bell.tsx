import Link from "next/link";
import { checkOrgPermission } from "@/server/authz/org-access";
import { countUnreadNotifications } from "@/server/training/notifications";
import { OrgSectionIcon } from "./org-section-icons";

/**
 * Stage 13: the notification bell of the organization header. Shows how many of the caller's
 * OWN notifications in this organization are unread (RLS); links to the notifications page.
 * Renders nothing when the caller cannot be confirmed (the page itself checks access anyway).
 */
export async function NotificationBell({ slug }: { slug: string }) {
  const access = await checkOrgPermission(slug, "org:view");
  if (access.status !== "ok") return null;
  let unread = 0;
  try {
    unread = await countUnreadNotifications({ user: access.user, org: access.org });
  } catch {
    unread = 0; // the bell must never break a page
  }
  const label = unread === 0 ? "Notifications" : `Notifications: ${unread} unread`;
  return (
    <Link
      href={`/org/${slug}/notifications`}
      aria-label={label}
      title={label}
      className="relative inline-flex size-11 items-center justify-center rounded-full text-[var(--ui-text-muted)] ring-1 ring-[var(--ui-border)] hover:bg-[var(--ui-surface-muted)] hover:text-[var(--ui-text)] focus-visible:outline-2 focus-visible:outline-[var(--ui-focus)]"
    >
      <OrgSectionIcon name="notifications" className="size-5" />
      {unread > 0 && (
        <span className="absolute -top-1 -right-1 flex min-w-5 items-center justify-center rounded-full bg-red-600 px-1.5 text-xs font-semibold text-white tabular-nums">
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </Link>
  );
}
