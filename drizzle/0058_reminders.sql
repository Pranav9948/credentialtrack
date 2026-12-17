ALTER TYPE "public"."notification_kind" ADD VALUE 'certificate_expiry';--> statement-breakpoint
ALTER TYPE "public"."notification_kind" ADD VALUE 'cohort_ending';--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "certificate_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "cohort_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "reminder_key" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_certificate_fk" FOREIGN KEY ("organization_id","certificate_id") REFERENCES "public"."certificates"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_cohort_fk" FOREIGN KEY ("organization_id","cohort_id") REFERENCES "public"."cohorts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_reminder_key" ON "notifications" USING btree ("organization_id","user_id","reminder_key") WHERE "notifications"."reminder_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "notifications_certificate_idx" ON "notifications" USING btree ("organization_id","certificate_id");--> statement-breakpoint
CREATE INDEX "notifications_cohort_idx" ON "notifications" USING btree ("organization_id","cohort_id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_reminder" CHECK (("notifications"."reminder_key" IS NULL AND "notifications"."certificate_id" IS NULL AND "notifications"."cohort_id" IS NULL)
       OR ("notifications"."reminder_key" IS NOT NULL AND char_length("notifications"."reminder_key") BETWEEN 1 AND 100
           AND "notifications"."assessment_request_id" IS NULL
           AND num_nonnulls("notifications"."certificate_id", "notifications"."cohort_id") = 1));--> statement-breakpoint
-- =====================================================================================
-- Stage 15: in-app reminders (decision D4, docs/stage-14-15-decisions.md).
--
--   certificate_expiry  the learner: 90, 60 and 30 days before the certificate expires, and when
--                       it has expired. Same windows as the staff page
--                       (app.certificate_expiry_window, 0032).
--   cohort_ending       every learner still enrolled: from 14 days before the cohort's last day.
--
-- There is no queue. WHAT IS DUE follows from the dates in the database each time the job runs, so
-- a missed run is made up for by the next one. Only the CURRENT window counts: after a long pause
-- a learner gets one message, not three. A certificate that expired more than 7 days ago gets no
-- message any more (first run, long outage).
--
-- A reminder IS a row in notifications: it exists (delivered in the app) or it does not exist yet.
-- read_at says whether it was read. The same reminder can exist only once: unique index
-- notifications_reminder_key. If a cohort's last day changes, the new day is a new reminder.
--
-- WHO: only someone who can open the page the reminder leads to: an ACTIVE learner member of an
-- ACTIVE organization, enrolled during the current membership (as app.learner_can_view_hours).
-- Not reminded: revoked certificates; certificates replaced by a later valid one of the same
-- program; cohorts that are not active; withdrawn or completed enrollments; archived programs
-- (cohorts only: a certificate stays valid when its program is archived).
--
-- Days are UTC days: organizations have no time zone.
--
-- Security: no policy changes. People still read only their OWN notifications of the current
-- organization, and the app role still cannot insert, change or delete one directly. The titles
-- hold the certificate's or cohort's name and a date, never a person's name.
--
-- The two new message types must not be used as values in this file: PostgreSQL allows that only
-- after the transaction that added them. Function bodies are not evaluated here.
-- =====================================================================================
SET ROLE credentialtrack_rls;

-- The scheduled job's step: creates up to p_batch_size due reminders across ALL organizations and
-- writes one audit entry per organization, in the same transaction. Returns counts only.
--
--   checked < p_batch_size and skipped = 0   nothing is left for now
--   skipped                                  not created in this call; still due in the next one
--
-- Each reminder is saved on its own (subtransaction). A member, cohort or certificate that is
-- being removed at this moment therefore costs only its own reminder, never the batch. The
-- function takes no row locks of its own; the foreign keys wait at most 2 seconds, and after 3
-- such waits the call ends early. Runs at the same time are safe (unique index).
--
-- force_custom_plan: a plan made while notifications is still small must not be kept for the
-- following calls of a large run (measured with 20,000 learners: 10 s per call instead of 0.4 s).
CREATE FUNCTION app.create_due_reminders(p_batch_size integer)
  RETURNS TABLE (checked integer, created integer, certificate_expiry integer,
                 cohort_ending integer, skipped integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s' SET plan_cache_mode = 'force_custom_plan'
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := now();
  v_today date := (now() AT TIME ZONE 'UTC')::date;
  v_id uuid;
  v_ids uuid[] := '{}';
  v_checked integer := 0;
  v_skipped integer := 0;
  v_waits integer := 0;
  r record;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;

  FOR r IN
    SELECT d.*
      FROM (
        SELECT c.organization_id, c.learner_user_id AS user_id,
               'certificate_expiry'::public.notification_kind AS kind,
               'Your certificate "' || c.title || '" '
                 || CASE WHEN c.expires_at <= v_now THEN 'expired on ' ELSE 'expires on ' END
                 || to_char(c.expires_at AT TIME ZONE 'UTC', 'FMDD FMMonth YYYY') AS title,
               c.id AS certificate_id, NULL::uuid AS cohort_id,
               'certificate:' || c.id || ':'
                 || coalesce(app.certificate_expiry_window(c.status, c.expires_at)::text,
                             'expired') AS reminder_key,
               c.expires_at AS due
          FROM public.certificates c
          JOIN public.enrollments e
            ON e.organization_id = c.organization_id AND e.id = c.enrollment_id
          JOIN public.memberships m
            ON m.organization_id = e.organization_id AND m.user_id = e.user_id
          JOIN public.organizations o ON o.id = e.organization_id
         WHERE c.status = 'valid'
           AND c.expires_at > v_now - interval '7 days'
           AND c.expires_at <= v_now + interval '2160 hours'
           AND m.status = 'active' AND m.role = 'learner' AND m.created_at <= e.created_at
           AND o.status = 'active'
           AND NOT EXISTS (SELECT 1 FROM public.certificates n
                            WHERE n.organization_id = c.organization_id
                              AND n.learner_user_id = c.learner_user_id
                              AND n.program_id = c.program_id AND n.status = 'valid'
                              AND (n.expires_at IS NULL OR n.expires_at > c.expires_at))
        UNION ALL
        SELECT k.organization_id, e.user_id, 'cohort_ending'::public.notification_kind,
               'Your cohort "' || k.name::text || '" ends on '
                 || to_char(k.end_date, 'FMDD FMMonth YYYY'),
               NULL::uuid, k.id,
               'cohort:' || k.id || ':' || to_char(k.end_date, 'YYYY-MM-DD'),
               k.end_date::timestamp AT TIME ZONE 'UTC'
          FROM public.cohorts k
          JOIN public.programs p ON p.organization_id = k.organization_id AND p.id = k.program_id
          JOIN public.enrollments e ON e.organization_id = k.organization_id AND e.cohort_id = k.id
          JOIN public.memberships m
            ON m.organization_id = e.organization_id AND m.user_id = e.user_id
          JOIN public.organizations o ON o.id = e.organization_id
         WHERE k.status = 'active' AND p.status = 'active' AND e.status = 'active'
           AND k.end_date BETWEEN v_today AND v_today + 14
           AND m.status = 'active' AND m.role = 'learner' AND m.created_at <= e.created_at
           AND o.status = 'active'
      ) d
     WHERE NOT EXISTS (SELECT 1 FROM public.notifications x
                        WHERE x.organization_id = d.organization_id AND x.user_id = d.user_id
                          AND x.reminder_key = d.reminder_key)
     -- The same order in every run, so that two runs wait for each other and never deadlock.
     ORDER BY d.due, d.reminder_key, d.user_id
     LIMIT p_batch_size
  LOOP
    v_checked := v_checked + 1;
    BEGIN
      INSERT INTO public.notifications (organization_id, user_id, kind, title, certificate_id,
                                        cohort_id, reminder_key)
      VALUES (r.organization_id, r.user_id, r.kind, r.title, r.certificate_id, r.cohort_id,
              r.reminder_key)
      ON CONFLICT (organization_id, user_id, reminder_key) WHERE reminder_key IS NOT NULL
        DO NOTHING
      RETURNING id INTO v_id;
      -- NULL: another run created it in the meantime.
      IF v_id IS NOT NULL THEN
        v_ids := v_ids || v_id;
      END IF;
    EXCEPTION
      WHEN foreign_key_violation THEN
        v_skipped := v_skipped + 1; -- just removed: not due any more in the next call
      WHEN lock_not_available OR deadlock_detected THEN
        v_skipped := v_skipped + 1;
        v_waits := v_waits + 1;
    END;
    EXIT WHEN v_waits >= 3;
  END LOOP;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                   details)
  SELECT n.organization_id, NULL, 'reminders.created', 'organization', n.organization_id::text,
         jsonb_build_object(
           'certificateExpiry', count(*) FILTER (WHERE n.certificate_id IS NOT NULL),
           'cohortEnding', count(*) FILTER (WHERE n.cohort_id IS NOT NULL))
    FROM public.notifications n
   WHERE n.id = ANY (v_ids)
   GROUP BY n.organization_id;

  RETURN QUERY
    SELECT v_checked, (count(*))::integer,
           (count(*) FILTER (WHERE n.certificate_id IS NOT NULL))::integer,
           (count(*) FILTER (WHERE n.cohort_id IS NOT NULL))::integer, v_skipped
      FROM public.notifications n
     WHERE n.id = ANY (v_ids);
END $$;

-- Like app.flag_certificate_expiry: the job connects as the app role. A web session that called it
-- could only start the same work earlier; it learns nothing but counts.
REVOKE ALL ON FUNCTION app.create_due_reminders(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.create_due_reminders(integer) TO credentialtrack_app;

RESET ROLE;
