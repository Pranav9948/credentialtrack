/**
 * Training hours were removed (drizzle/0042, 0043): learners cannot log hours and the app cannot
 * read them any more, but entries that already exist are KEPT in the database (history). Tests
 * that check old entries never count create them here with the TEST admin connection, in the
 * learner's own app context, so the unchanged app.hour_entries_guard() checks them exactly as it
 * checked a learner's submission before. `status: "approved"` then marks the entry approved the
 * way the old review did (the review functions no longer exist), so a test can show that even
 * APPROVED old hours change nothing.
 */

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export interface LegacyHoursInput {
  orgId: string;
  enrollmentId: string;
  learnerId: string;
  minutes: number;
  /** YYYY-MM-DD; default: today in the database. */
  activityDate?: string;
  description?: string;
  category?: string;
  assignedReviewerId?: string | null;
  /** "approved": an old entry that staff had approved (default: still submitted). */
  status?: "submitted" | "approved";
}

export interface LegacyHourEntry {
  id: string;
  minutes: number;
  status: string;
  category: string;
  activityDate: string;
  assignedReviewerUserId: string | null;
}

/** Inserts one SUBMITTED entry as the learner would have before Stage 12.12. */
export async function insertLegacyHours(
  q: Query,
  input: LegacyHoursInput,
): Promise<LegacyHourEntry> {
  await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
    input.learnerId,
    input.orgId,
  ]);
  try {
    const { rows } = await q(
      `INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date,
                                 minutes, description, category, assigned_reviewer_user_id)
       VALUES ($1, $2, $3, COALESCE($4::date, current_date), $5, $6,
               COALESCE($7, 'other')::hour_category, $8)
       RETURNING id, minutes, status::text AS status, category::text AS category,
                 activity_date::text AS activity_date,
                 assigned_reviewer_user_id`,
      [
        input.orgId,
        input.enrollmentId,
        input.learnerId,
        input.activityDate ?? null,
        input.minutes,
        input.description ?? "Ward round",
        input.category ?? null,
        input.assignedReviewerId ?? null,
      ],
    );
    const r = rows[0];
    if (input.status === "approved") {
      // The review functions were dropped (0043): set the old reviewed state directly, with the
      // guard off for this one statement (test connection only).
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q("UPDATE hour_entries SET status = 'approved', reviewed_at = now() WHERE id = $1", [
        r.id,
      ]);
      await q("COMMIT");
      r.status = "approved";
    }
    await q(
      `INSERT INTO audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                 details)
       VALUES ($1, $2, 'hours.submitted', 'hour_entry', $3, $4)`,
      [
        input.orgId,
        input.learnerId,
        r.id,
        JSON.stringify({
          entryId: r.id,
          enrollmentId: input.enrollmentId,
          learnerUserId: input.learnerId,
          minutes: Number(r.minutes),
          category: r.category,
          reviewerUserId: input.assignedReviewerId ?? null,
        }),
      ],
    );
    return {
      id: r.id as string,
      minutes: Number(r.minutes),
      status: r.status as string,
      category: r.category as string,
      activityDate: r.activity_date as string,
      assignedReviewerUserId: (r.assigned_reviewer_user_id as string | null) ?? null,
    };
  } finally {
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  }
}
