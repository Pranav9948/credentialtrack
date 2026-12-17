import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { listNotifications, notificationHref } from "@/server/training/notifications";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { ActionForm } from "../_training/action-form";
import { markNotificationsReadAction } from "../_training/actions";
import { EmptyState, Panel } from "../_training/detail-ui";
import { formatDateTime } from "../_training/format";
import { OrgPageSkeleton } from "../_training/org-skeleton";

export const metadata = { title: "Notifications" };

/**
 * Stage 13: the caller's OWN notifications in this organization (newest 100). Opening one
 * goes to the assessment, or for a reminder (Stage 15) to their certificates or training; "Mark all as read" clears the bell.
 */
export default function NotificationsPage({ params }: PageProps<"/org/[slug]/notifications">) {
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading notifications…" />}>
        <Notifications params={params} />
      </Suspense>
    </main>
  );
}

async function Notifications({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.notifications,
    `/org/${slug}/notifications`,
  );
  const s = access.org.slug;
  const list = await listNotifications(access, 100);
  const unread = list.filter((n) => !n.read).length;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="notifications" />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-[var(--ui-text)]">
            Notifications
          </h2>
          <p className="mt-1.5 text-sm text-[var(--ui-text-muted)]">
            {unread === 0 ? "You are all caught up." : `${unread} unread.`}
          </p>
        </div>
        {unread > 0 && (
          <ActionForm
            action={markNotificationsReadAction.bind(null, s, null)}
            submitLabel="Mark all as read"
            variant="brandSecondary"
          />
        )}
      </div>
      <Panel id="notifications" title="Latest" count={list.length}>
        {list.length === 0 ? (
          <EmptyState icon="notifications" title="No notifications yet">
            You will be notified here about assessments, expiring certificates and cohorts that end
            soon.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-[var(--ui-border)]">
            {list.map((n) => (
              <li
                key={n.id}
                className={`flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${n.read ? "" : "bg-brand-50/60 dark:bg-brand-950/40"}`}
              >
                <div className="min-w-0">
                  <Link
                    href={notificationHref(s, n)}
                    className="font-medium break-words text-[var(--ui-text)] hover:underline"
                  >
                    {!n.read && <span className="sr-only">Unread: </span>}
                    {n.title}
                  </Link>
                  <p className="mt-0.5 text-xs text-[var(--ui-text-subtle)] tabular-nums">
                    {formatDateTime(n.createdAt)}
                  </p>
                </div>
                {!n.read && (
                  <ActionForm
                    action={markNotificationsReadAction.bind(null, s, n.id)}
                    submitLabel="Mark as read"
                    variant="compact"
                    className="flex shrink-0 flex-col gap-1"
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
