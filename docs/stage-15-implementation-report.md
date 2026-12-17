# Stage 15 – In-app reminders: implementation report

|           |                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Date      | 2026-12-17                                                                                                                            |
| Approved  | D4: in-app reminders from our own Lambda ([decision paper](stage-14-15-decisions.md))                                                 |
| Status    | Built and tested locally. Local commit only: **not pushed, not deployed**                                                             |
| Migration | `0058_reminders`, run on `credentialtrack_test` only                                                                                  |
| Not part  | Email, n8n, overdue messages, scheduled reports: the original Stage 15 plan is **not** complete. No paid service or new package added |

## 1. What people get

| Message                                      | Who                                | When                                                                       | Opens           |
| -------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------- | --------------- |
| Your certificate "…" expires on 3 March 2027 | The learner                        | Once each in the 90, 60 and 30 days before                                 | My certificates |
| Your certificate "…" expired on …            | The learner                        | Once, if it expired in the last 7 days                                     | My certificates |
| Your cohort "…" ends on …                    | Every learner still enrolled in it | From 14 days before the last day, once. If the last day changes, once more | My training     |

They appear under the bell with the other messages. Nobody is reminded who could not open the page: disabled members, suspended organizations, people who
are no longer learners, or who left and joined again after the enrollment. Also no reminder for revoked certificates, for certificates replaced by a later
one of the same program, and for cohorts that are planned, completed or cancelled.

## 2. How it works

| Question          | Answer                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Scheduling**    | No list of planned reminders. Each run asks the database what is due **now**. So a changed date needs no correction, and a missed run is made up for by the next one |
| **How often**     | Every 6 hours. The decision paper said daily; running more often costs almost nothing and repairs a failed run the same day                                          |
| **Delivery**      | Saving the message **is** the delivery. There is no state "sent but not arrived"                                                                                     |
| **Status**        | Not there yet → unread → read (`read_at`, as for all messages)                                                                                                       |
| **No duplicates** | A unique key per person and reminder, e.g. `certificate:<id>:30`. The database refuses a second one, also when two runs overlap                                      |
| **Failures**      | Each call saves everything or nothing. Short database problems: tried again after 1 and 5 seconds. Then the run counts as failed, and the next one goes on           |
| **One bad case**  | A member who is being removed at that moment costs only their own reminder. The others are still created                                                             |
| **Audit**         | One entry `reminders.created` per organization and call, with counts only, saved together with the messages                                                          |
| **Privacy**       | A message holds the name of the certificate or cohort and a date. No person's name, no email. The log holds counts and codes only                                    |
| **Days**          | Counted in UTC: the database has no time zone per organization                                                                                                       |

## 3. Migration 0058

**Effects**

1. Two new message types.
2. Three new, empty columns in `notifications`: certificate, cohort, reminder key. Existing messages stay as they are.
3. Two foreign keys: a certificate or cohort must belong to the **same organization**, and its reminders disappear with it.
4. One unique index (no duplicates), two normal indexes, and one rule: a reminder has a key and exactly one subject.
5. One function, `app.create_due_reminders`. Only the app's existing database role may call it.

**Not changed:** roles, rights on tables, row security, older migrations, existing rows. The app role still cannot create, change or delete a message directly.

**While it runs** on a live database, `notifications` is locked briefly. The table is small, so this takes moments.

**Going back:** the job can simply be switched off. PostgreSQL cannot remove a message type, so an older app version must not run once reminders exist.
It would still show them, but their link would lead to the list of messages.

### Exact SQL

```sql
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
```

## 4. Database check

| Check                                                        | Result                                                                                                   |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Identity confirmed before the run                            | Database `credentialtrack_test`, server `localhost:5432`, PostgreSQL 17.12, role `credentialtrack_owner` |
| Migrations in the test database                              | 58 → 59                                                                                                  |
| Rows in the test database                                    | Unchanged by the migration                                                                               |
| `credentialtrack` (development), browser and manual database | Read only, to compare: 48, 58 and 31 migrations before and after. Not changed                            |
| Row security on `notifications`                              | Still on and forced, same policies                                                                       |
| Migration check (history, drift, append-only)                | Pass                                                                                                     |

**One correction after the first run.** A speed test with 20,000 learners showed 10 seconds per call. Causes: a helper function that ran for every enrollment,
and a query plan kept from when the table was small. The helper function is gone and the plan is made new for each call: now at most 0.4 seconds, 24,500 reminders in
13.5 seconds. Because 0058 was not committed yet, the file was corrected and **only its function** was replaced in the test database. The GitHub checks
will run the final file on an empty database; that has not happened yet.

## 5. Files

| Part            | Files                                                                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database        | `drizzle/0058_reminders.sql`, its snapshot and journal entry, `src/server/db/schema.ts`                                                                               |
| Job             | `src/server/reminders/worker.ts`, `src/lambda/reminders.ts`                                                                                                           |
| Local command   | `npm run reminders` (`scripts/reminders/`). Works only with a database on this computer that has 0058                                                                 |
| Pages           | `src/server/training/notifications.ts` (links), `notifications/page.tsx` (text of the empty list)                                                                     |
| Schedule (code) | `infra/lib/reminder-stack.ts`, `infra/bin/reminders.ts`: a small stack of its own. The integrations stack and the Option B files are unchanged                        |
| Tests           | `tests/db/reminders.test.ts`, `tests/reminders/reminder-worker.test.ts`, `infra/test/reminders.test.ts`, `tests/db/schema-integrity.test.ts` (number of foreign keys) |

## 6. Tests

| Check                                          | Result                                                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| New database tests                             | 41 passed, four runs: exact day limits, time zones, exclusions, two organizations, rights, audit, two connections |
| New tests of the job, the Lambda and the links | 21 passed: repeats, time limit, safe log, refused settings                                                        |
| Infrastructure tests                           | 85 passed (5 new)                                                                                                 |
| **Full suite, one worker**                     | **178 files, 3,476 tests passed, 0 failed**                                                                       |
| Types (app and infrastructure), formatting     | Pass                                                                                                              |
| Lint                                           | 0 errors, the 2 older warnings                                                                                    |
| Real Lambda file, without AWS                  | Builds; fails safely without settings and without a database                                                      |
| `npm run reminders`                            | Runs against the test database; nothing was due                                                                   |
| Production build                               | Passed later the same day, together with Stage 13.9                                                               |
| Browser, AWS                                   | **Not run**                                                                                                       |

The first full run had one failure: a guard that counts the foreign keys of the whole database (89). Migration 0058 adds two on purpose, so the number is now 91. The
second full run had none.

## 7. Limits and open points

- **Nothing was tried on AWS or in a browser.** The development database does not have 0058, so the job cannot run there yet.
- **Found on the way:** the older job that writes "certificate expires soon" into the **audit log** (Stage 11.8) was never given a schedule on AWS. The new reminders do not
  need it. Switching it on is a separate decision.
- A certificate that is valid for less than 90 days gets its first reminder soon after it is issued. The same goes for cohorts shorter than 14 days.
- Messages are never deleted, as before. A rule for old messages can come later.
- There is no setting to switch reminders off, for a person or an organization.
- No alarm yet when the job fails (Stage 16).

## 8. Deployment, when approved

1. Commit, push, GitHub checks.
2. New app image, then the migration task (0058 runs together with 0048 to 0057), then the web service.
3. Compare and deploy the reminder stack: `npx cdk diff --app "npx tsx bin/reminders.ts" -c stage=dev …`. The six settings are listed in `infra/lib/reminder-stack.ts`.
4. Start the Lambda once by hand and read its counts. The first run creates all current reminders at once.

The stack itself has no fixed monthly costs: no new password, key, endpoint or database. The Lambda runs about 120 times a month. It reserves no copies, so the
limit of 112 from Stage 13.8 does not change.
