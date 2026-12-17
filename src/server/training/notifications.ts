import "server-only";
import { sql } from "drizzle-orm";
import { withDbContext } from "@/server/db/context";
import type { NotificationKind } from "@/server/db/schema";
import { dbContext, idParam, type OrgActor } from "./common";

/**
 * In-app notifications (Stage 13). Created only by the trusted assessment functions
 * (drizzle/0046) and the reminder job (Stage 15, drizzle/0058). RLS: a user reads only their OWN notifications of the current organization;
 * marking as read goes through app.notifications_mark_read (own rows only).
 */

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  title: string;
  requestId: string | null;
  read: boolean;
  createdAt: Date;
}

/**
 * Where a notification leads: learners to their assessment, staff to the request; reminders to the
 * learner's certificates or training.
 */
export function notificationHref(slug: string, n: Pick<AppNotification, "kind" | "requestId">) {
  if (n.kind === "certificate_expiry") return `/org/${slug}/my-certificates`;
  if (n.kind === "cohort_ending") return `/org/${slug}/my-training`;
  if (!n.requestId) return `/org/${slug}/notifications`;
  return n.kind === "assessment_questions_sent" || n.kind === "assessment_marked"
    ? `/org/${slug}/my-assessments/${n.requestId}`
    : `/org/${slug}/assessment-requests/${n.requestId}`;
}

export async function listNotifications(actor: OrgActor, limit = 50): Promise<AppNotification[]> {
  return withDbContext(dbContext(actor), async (tx) => {
    const result = await tx.execute<{
      id: string;
      kind: NotificationKind;
      title: string;
      assessment_request_id: string | null;
      read_at: Date | string | null;
      created_at: Date | string;
    }>(sql`
      SELECT n.id, n.kind, n.title, n.assessment_request_id, n.read_at, n.created_at
        FROM notifications n
       WHERE n.organization_id = ${actor.org.id}::uuid AND n.user_id = ${actor.user.id}::uuid
       ORDER BY n.created_at DESC, n.id
       LIMIT ${Math.min(Math.max(limit, 1), 200)}`);
    return result.rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      title: r.title,
      requestId: r.assessment_request_id,
      read: r.read_at !== null,
      createdAt: r.created_at instanceof Date ? r.created_at : new Date(r.created_at),
    }));
  });
}

export async function countUnreadNotifications(actor: OrgActor): Promise<number> {
  return withDbContext(dbContext(actor), async (tx) => {
    const result = await tx.execute<{ n: number | string }>(sql`
      SELECT count(*) AS n FROM notifications n
       WHERE n.organization_id = ${actor.org.id}::uuid AND n.user_id = ${actor.user.id}::uuid
         AND n.read_at IS NULL`);
    return Number(result.rows[0]?.n ?? 0);
  });
}

/** Marks the caller's notifications as read: the given ids, or all when `ids` is null. */
export async function markNotificationsRead(
  actor: OrgActor,
  ids: string[] | null,
): Promise<number> {
  const valid = ids === null ? null : ids.filter((id) => idParam.safeParse(id).success);
  if (valid !== null && valid.length === 0) return 0;
  return withDbContext(dbContext(actor), async (tx) => {
    const result = await tx.execute<{ n: number }>(
      valid === null
        ? sql`SELECT app.notifications_mark_read(${actor.org.id}::uuid, NULL) AS n`
        : sql`SELECT app.notifications_mark_read(${actor.org.id}::uuid,
                ${`{${valid.join(",")}}`}::uuid[]) AS n`,
    );
    return Number(result.rows[0]?.n ?? 0);
  });
}
