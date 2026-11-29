CREATE TYPE "public"."hour_entry_status" AS ENUM('submitted', 'approved', 'rejected', 'withdrawn');--> statement-breakpoint
CREATE TABLE "hour_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"learner_user_id" uuid NOT NULL,
	"activity_date" date NOT NULL,
	"minutes" integer NOT NULL,
	"description" text NOT NULL,
	"status" "hour_entry_status" DEFAULT 'submitted' NOT NULL,
	"reviewed_at" timestamp with time zone,
	"reviewed_by_user_id" uuid,
	"review_note" text,
	"withdrawn_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hour_entries_minutes_range" CHECK ("hour_entries"."minutes" BETWEEN 1 AND 720),
	CONSTRAINT "hour_entries_description_length" CHECK (char_length(btrim("hour_entries"."description")) BETWEEN 1 AND 1000),
	CONSTRAINT "hour_entries_review_note_length" CHECK ("hour_entries"."review_note" IS NULL OR char_length("hour_entries"."review_note") <= 1000),
	CONSTRAINT "hour_entries_lifecycle" CHECK (("hour_entries"."status" = 'submitted' AND "hour_entries"."reviewed_at" IS NULL AND "hour_entries"."reviewed_by_user_id" IS NULL
            AND "hour_entries"."review_note" IS NULL AND "hour_entries"."withdrawn_at" IS NULL)
       OR ("hour_entries"."status" = 'approved' AND "hour_entries"."reviewed_at" IS NOT NULL AND "hour_entries"."withdrawn_at" IS NULL)
       OR ("hour_entries"."status" = 'rejected' AND "hour_entries"."reviewed_at" IS NOT NULL AND "hour_entries"."withdrawn_at" IS NULL
            AND "hour_entries"."review_note" IS NOT NULL AND btrim("hour_entries"."review_note") <> '')
       OR ("hour_entries"."status" = 'withdrawn' AND "hour_entries"."withdrawn_at" IS NOT NULL AND "hour_entries"."reviewed_at" IS NULL
            AND "hour_entries"."reviewed_by_user_id" IS NULL AND "hour_entries"."review_note" IS NULL)),
	CONSTRAINT "hour_entries_no_self_review" CHECK ("hour_entries"."reviewed_by_user_id" IS NULL OR "hour_entries"."reviewed_by_user_id" <> "hour_entries"."learner_user_id")
);
--> statement-breakpoint
-- (Moved before the foreign keys: hour_entries_enrollment_fk needs this unique constraint.)
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_org_id_user_key" UNIQUE("organization_id","id","user_id");--> statement-breakpoint
ALTER TABLE "hour_entries" ADD CONSTRAINT "hour_entries_reviewed_by_user_id_users_id_fk" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hour_entries" ADD CONSTRAINT "hour_entries_enrollment_fk" FOREIGN KEY ("organization_id","enrollment_id","learner_user_id") REFERENCES "public"."enrollments"("organization_id","id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hour_entries_enrollment_idx" ON "hour_entries" USING btree ("organization_id","enrollment_id","learner_user_id");
--> statement-breakpoint
-- =====================================================================================
-- Security for hour entries (Stage 6.7) - in the SAME migration as the table (default
-- privileges would otherwise give the app role full access to the new table; see 0007).
-- Runs as credentialtrack_owner, inside the migration transaction.
--
-- Rules (must match src/server/authz/permissions.ts; tests/db/hours-rls.test.ts checks):
--   log hours (INSERT)            hours:submit-own  learner, own ACTIVE enrollment of an ACTIVE
--                                                   cohort, created during the current membership
--   edit / withdraw own entry     hours:submit-own  only through app.hours_edit / app.hours_withdraw
--   approve / reject              hours:approve     owner, admin, coordinator, assessor; only through
--                                                   app.hours_review; NEVER the entry's own learner
--   view all                      enrollments:view  owner, admin, coordinator, assessor
--   view own                      learner, entries of enrollments from the CURRENT membership
--   delete                        nobody
-- NO Platform Admin exception.
--
-- LOCK ORDER (README "Lock order"): membership -> advisory (org, learner) -> cohort ->
-- enrollment -> hour entry. Existing hour entries are changed ONLY by the definer functions
-- below (the app role has no UPDATE privilege), which lock cohort -> enrollment -> entry; staff
-- review locks only the entry. No supported path locks an entry and then waits for a parent.
-- =====================================================================================

-- --------------------------------------------------------------- app-role privileges
-- SELECT and INSERT only. No UPDATE: a direct UPDATE would lock the entry row before any
-- trigger runs (breaking the lock order), so every change goes through the definer functions.
REVOKE ALL ON public.hour_entries FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT ON public.hour_entries TO credentialtrack_app;

-- ---------------------------------------------- helper-role (definer) privileges
-- hour_entries: read + the changeable columns (UPDATE is also what allows FOR UPDATE).
-- cohorts.status: ONLY so app.lock_for_hours can lock a cohort row FOR SHARE (PostgreSQL requires
-- UPDATE privilege for row locks). No function ever updates cohorts (tested).
GRANT SELECT, UPDATE (activity_date, minutes, description, status, review_note)
  ON public.hour_entries TO credentialtrack_rls;
GRANT UPDATE (status) ON public.cohorts TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.hour_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hour_entries FORCE ROW LEVEL SECURITY;

-- --------------------------------------------- definer functions (owned by RLS role)
-- Fixed search_path; every table fully qualified. The helper role bypasses RLS, so each function
-- checks the verified context itself (app.current_org_id / app.current_user_id) and filters
-- explicitly by organization.
SET ROLE credentialtrack_rls;

-- May the CALLING learner see the hour entries of this enrollment? Own enrollment, created during
-- the CURRENT membership (any enrollment status: withdrawn ones are read-only history).
CREATE FUNCTION app.learner_can_view_hours(p_org_id uuid, p_enrollment_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.enrollments e
                       JOIN public.memberships m
                         ON m.organization_id = e.organization_id AND m.user_id = e.user_id
                       JOIN public.organizations o ON o.id = e.organization_id
                       WHERE p_org_id = app.current_org_id()
                         AND e.organization_id = p_org_id
                         AND e.id = p_enrollment_id
                         AND e.user_id = app.current_user_id()
                         AND e.created_at >= m.created_at
                         AND m.status = 'active'
                         AND m.role = 'learner'
                         AND o.status = 'active') $$;

-- May the CALLING learner log hours on this enrollment? As above, plus the enrollment and its
-- cohort are active. (Used by the INSERT policy; the guard re-checks under lock.)
CREATE FUNCTION app.learner_can_log_hours(p_org_id uuid, p_enrollment_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT app.learner_can_view_hours(p_org_id, p_enrollment_id)
           AND EXISTS (SELECT 1 FROM public.enrollments e
                       JOIN public.cohorts c
                         ON c.organization_id = e.organization_id AND c.id = e.cohort_id
                       WHERE e.organization_id = p_org_id
                         AND e.id = p_enrollment_id
                         AND e.status = 'active'
                         AND c.status = 'active') $$;

-- Locks the enrollment's COHORT, then the ENROLLMENT (FOR SHARE), in two separate statements so
-- the order never depends on a query plan, and returns their state read AFTER locking. Only for
-- the calling learner's own current-membership enrollment; otherwise all results are null.
-- Called by the insert guard and by hours_edit / hours_withdraw. NOT executable by the app role.
CREATE FUNCTION app.lock_for_hours(p_org_id uuid, p_enrollment_id uuid,
                                   OUT enrollment_status public.enrollment_status,
                                   OUT cohort_status public.cohort_status,
                                   OUT cohort_start date, OUT cohort_end date)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_cohort_id uuid;
BEGIN
  IF NOT app.learner_can_view_hours(p_org_id, p_enrollment_id) THEN
    RETURN;
  END IF;
  -- cohort_id never changes, so it can be read without a lock.
  SELECT e.cohort_id INTO v_cohort_id FROM public.enrollments e
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id;
  -- 1. cohort
  SELECT c.status, c.start_date, c.end_date INTO cohort_status, cohort_start, cohort_end
    FROM public.cohorts c
   WHERE c.organization_id = p_org_id AND c.id = v_cohort_id
     FOR SHARE;
  -- 2. enrollment (status re-read after the lock)
  SELECT e.status INTO enrollment_status FROM public.enrollments e
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
     FOR SHARE;
END $$;

-- The guard: path-independent rules on every insert and update. Runs as the helper role so it
-- can call app.lock_for_hours (which the app role cannot execute). RLS still checks the INSERT
-- as the app role. On UPDATE it takes NO locks: updates only happen inside the definer functions
-- below, which already hold the locks in the documented order.
CREATE FUNCTION app.hour_entries_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v record;
  v_latest date := (now() AT TIME ZONE 'UTC')::date + 1;
  v_start date;
  v_end date;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'submitted' OR NEW.reviewed_at IS NOT NULL OR NEW.reviewed_by_user_id IS NOT NULL
       OR NEW.review_note IS NOT NULL OR NEW.withdrawn_at IS NOT NULL THEN
      RAISE EXCEPTION 'A new hour entry must be submitted' USING ERRCODE = '23514';
    END IF;
    -- Lock order: cohort -> enrollment (the new entry row does not exist yet).
    SELECT * INTO v FROM app.lock_for_hours(NEW.organization_id, NEW.enrollment_id);
    IF v.enrollment_status IS DISTINCT FROM 'active' OR v.cohort_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'Hours can only be logged for active enrollments in active cohorts'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.activity_date < v.cohort_start OR NEW.activity_date > LEAST(v.cohort_end, v_latest) THEN
      RAISE EXCEPTION 'The activity date must be within the cohort dates and not in the future'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE (only inside app.hours_edit / hours_withdraw / hours_review)
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id
     OR NEW.learner_user_id IS DISTINCT FROM OLD.learner_user_id THEN
    RAISE EXCEPTION 'Hour entry ownership cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.status <> 'submitted' THEN
    RAISE EXCEPTION 'Only submitted hour entries can be changed' USING ERRCODE = '23514';
  END IF;
  -- Lifecycle fields always come from here, never from the statement.
  NEW.reviewed_at := OLD.reviewed_at;
  NEW.reviewed_by_user_id := OLD.reviewed_by_user_id;
  NEW.withdrawn_at := OLD.withdrawn_at;

  IF NEW.status IN ('submitted', 'withdrawn') THEN
    -- The learner's own changes.
    IF app.current_user_id() IS DISTINCT FROM OLD.learner_user_id THEN
      RAISE EXCEPTION 'Only the learner can change their own hour entry' USING ERRCODE = '42501';
    END IF;
    IF NEW.review_note IS DISTINCT FROM OLD.review_note THEN
      RAISE EXCEPTION 'Review notes can only be set when reviewing' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'withdrawn' THEN
      IF NEW.activity_date IS DISTINCT FROM OLD.activity_date OR NEW.minutes IS DISTINCT FROM OLD.minutes
         OR NEW.description IS DISTINCT FROM OLD.description THEN
        RAISE EXCEPTION 'Hour entry details cannot be changed when withdrawing or reviewing'
          USING ERRCODE = '23514';
      END IF;
      NEW.withdrawn_at := now();
    ELSIF NEW.activity_date IS DISTINCT FROM OLD.activity_date THEN
      SELECT c.start_date, c.end_date INTO v_start, v_end
        FROM public.enrollments e
        JOIN public.cohorts c ON c.organization_id = e.organization_id AND c.id = e.cohort_id
       WHERE e.organization_id = NEW.organization_id AND e.id = NEW.enrollment_id;
      IF NEW.activity_date < v_start OR NEW.activity_date > LEAST(v_end, v_latest) THEN
        RAISE EXCEPTION 'The activity date must be within the cohort dates and not in the future'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    -- approved / rejected: staff review, never by the entry's own learner.
    IF app.current_user_id() IS NULL OR app.current_user_id() = OLD.learner_user_id THEN
      RAISE EXCEPTION 'You cannot review your own hours' USING ERRCODE = '42501';
    END IF;
    IF NOT app.has_org_role(OLD.organization_id,
             ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]) THEN
      RAISE EXCEPTION 'Only staff can review hours' USING ERRCODE = '42501';
    END IF;
    IF NEW.activity_date IS DISTINCT FROM OLD.activity_date OR NEW.minutes IS DISTINCT FROM OLD.minutes
       OR NEW.description IS DISTINCT FROM OLD.description THEN
      RAISE EXCEPTION 'Hour entry details cannot be changed when withdrawing or reviewing'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'rejected' AND (NEW.review_note IS NULL OR btrim(NEW.review_note) = '') THEN
      RAISE EXCEPTION 'A reason is required to reject hours' USING ERRCODE = '23514';
    END IF;
    NEW.reviewed_at := now();
    NEW.reviewed_by_user_id := app.current_user_id();
  END IF;
  RETURN NEW;
END $$;

-- Learner edits their own SUBMITTED entry (enrollment and cohort active). NULL arguments keep the
-- current value. Returns the entry id, or NULL if it is not the caller's visible entry.
-- Locks: cohort -> enrollment (lock_for_hours) -> entry.
CREATE FUNCTION app.hours_edit(p_org_id uuid, p_entry_id uuid, p_activity_date date,
                               p_minutes integer, p_description text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_enrollment_id uuid;
  v_lock record;
  v_old record;
  v_fields text[] := ARRAY[]::text[];
  v_latest date := (now() AT TIME ZONE 'UTC')::date + 1;
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT h.enrollment_id INTO v_enrollment_id FROM public.hour_entries h
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id
     AND h.learner_user_id = app.current_user_id();
  IF v_enrollment_id IS NULL OR NOT app.learner_can_view_hours(p_org_id, v_enrollment_id) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_lock FROM app.lock_for_hours(p_org_id, v_enrollment_id); -- cohort, enrollment
  SELECT * INTO v_old FROM public.hour_entries h
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id
     FOR UPDATE;                                                            -- entry, last
  IF v_old.status <> 'submitted' THEN
    RAISE EXCEPTION 'Only submitted hour entries can be changed' USING ERRCODE = '23514';
  END IF;
  IF v_lock.enrollment_status IS DISTINCT FROM 'active' OR v_lock.cohort_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Hours can only be logged for active enrollments in active cohorts'
      USING ERRCODE = '23514';
  END IF;
  IF p_activity_date IS NOT NULL AND p_activity_date IS DISTINCT FROM v_old.activity_date THEN
    IF p_activity_date < v_lock.cohort_start OR p_activity_date > LEAST(v_lock.cohort_end, v_latest) THEN
      RAISE EXCEPTION 'The activity date must be within the cohort dates and not in the future'
        USING ERRCODE = '23514';
    END IF;
    v_fields := array_append(v_fields, 'activityDate');
  END IF;
  IF p_minutes IS NOT NULL AND p_minutes IS DISTINCT FROM v_old.minutes THEN
    v_fields := array_append(v_fields, 'minutes');
  END IF;
  IF p_description IS NOT NULL AND p_description IS DISTINCT FROM v_old.description THEN
    v_fields := array_append(v_fields, 'description');
  END IF;
  IF cardinality(v_fields) = 0 THEN
    RETURN p_entry_id; -- nothing to change, nothing to audit
  END IF;
  UPDATE public.hour_entries h
     SET activity_date = COALESCE(p_activity_date, h.activity_date),
         minutes = COALESCE(p_minutes, h.minutes),
         description = COALESCE(p_description, h.description)
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id;
  -- Never the description: it may contain personal details.
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'hours.updated', 'hour_entry', p_entry_id::text,
          jsonb_build_object('entryId', p_entry_id, 'enrollmentId', v_enrollment_id,
                             'learnerUserId', v_old.learner_user_id,
                             'minutes', COALESCE(p_minutes, v_old.minutes),
                             'fields', to_jsonb(v_fields)));
  RETURN p_entry_id;
END $$;

-- Learner withdraws their own SUBMITTED entry (enrollment and cohort active).
-- Locks: cohort -> enrollment -> entry.
CREATE FUNCTION app.hours_withdraw(p_org_id uuid, p_entry_id uuid) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_enrollment_id uuid;
  v_lock record;
  v_old record;
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT h.enrollment_id INTO v_enrollment_id FROM public.hour_entries h
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id
     AND h.learner_user_id = app.current_user_id();
  IF v_enrollment_id IS NULL OR NOT app.learner_can_view_hours(p_org_id, v_enrollment_id) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_lock FROM app.lock_for_hours(p_org_id, v_enrollment_id); -- cohort, enrollment
  SELECT * INTO v_old FROM public.hour_entries h
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id
     FOR UPDATE;                                                            -- entry, last
  IF v_old.status <> 'submitted' THEN
    RAISE EXCEPTION 'Only submitted hour entries can be changed' USING ERRCODE = '23514';
  END IF;
  IF v_lock.enrollment_status IS DISTINCT FROM 'active' OR v_lock.cohort_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Hours can only be logged for active enrollments in active cohorts'
      USING ERRCODE = '23514';
  END IF;
  UPDATE public.hour_entries h SET status = 'withdrawn'
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'hours.withdrawn', 'hour_entry', p_entry_id::text,
          jsonb_build_object('entryId', p_entry_id, 'enrollmentId', v_enrollment_id,
                             'learnerUserId', v_old.learner_user_id, 'minutes', v_old.minutes));
  RETURN p_entry_id;
END $$;

-- Staff approve or reject a SUBMITTED entry - whatever the enrollment or cohort status - never
-- their own. Returns the entry id, or NULL if the caller is not staff of the organization or the
-- entry does not exist there. Locks: the entry only.
CREATE FUNCTION app.hours_review(p_org_id uuid, p_entry_id uuid,
                                 p_decision public.hour_entry_status, p_note text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_old record;
  v_note text := NULLIF(btrim(p_note), '');
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.has_org_role(p_org_id,
              ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]) THEN
    RETURN NULL;
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'A review must approve or reject' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_old FROM public.hour_entries h
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_old.learner_user_id = app.current_user_id() THEN
    RAISE EXCEPTION 'You cannot review your own hours' USING ERRCODE = '42501';
  END IF;
  IF v_old.status <> 'submitted' THEN
    RAISE EXCEPTION 'Only submitted hour entries can be changed' USING ERRCODE = '23514';
  END IF;
  IF p_decision = 'rejected' AND v_note IS NULL THEN
    RAISE EXCEPTION 'A reason is required to reject hours' USING ERRCODE = '23514';
  END IF;
  UPDATE public.hour_entries h SET status = p_decision, review_note = v_note
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id;
  -- Never the note: it may contain personal details.
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'hours.' || p_decision::text, 'hour_entry', p_entry_id::text,
          jsonb_build_object('entryId', p_entry_id, 'enrollmentId', v_old.enrollment_id,
                             'learnerUserId', v_old.learner_user_id, 'minutes', v_old.minutes,
                             'from', 'submitted', 'to', p_decision));
  RETURN p_entry_id;
END $$;

-- EXECUTE: the RLS helpers and the three change functions for the app role. lock_for_hours and
-- the guard: NOT for the app role (only called internally, as the helper role).
REVOKE ALL ON FUNCTION app.learner_can_view_hours(uuid, uuid), app.learner_can_log_hours(uuid, uuid),
  app.lock_for_hours(uuid, uuid), app.hour_entries_guard(),
  app.hours_edit(uuid, uuid, date, integer, text), app.hours_withdraw(uuid, uuid),
  app.hours_review(uuid, uuid, public.hour_entry_status, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.learner_can_view_hours(uuid, uuid), app.learner_can_log_hours(uuid, uuid),
  app.hours_edit(uuid, uuid, date, integer, text), app.hours_withdraw(uuid, uuid),
  app.hours_review(uuid, uuid, public.hour_entry_status, text) TO credentialtrack_app;
GRANT EXECUTE ON FUNCTION app.hour_entries_guard() TO credentialtrack_owner;
RESET ROLE;

-- ------------------------------------------------------------------------ policies
-- No UPDATE or DELETE policy: the app role cannot do either.
CREATE POLICY hour_entries_select ON public.hour_entries FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND (app.has_org_role(organization_id,
                ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
              OR (learner_user_id = app.current_user_id()
                  AND app.learner_can_view_hours(organization_id, enrollment_id))));
CREATE POLICY hour_entries_insert ON public.hour_entries FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND learner_user_id = app.current_user_id()
              AND app.learner_can_log_hours(organization_id, enrollment_id));

-- ---------------------------------------------------------------------- triggers
CREATE TRIGGER hour_entries_guard BEFORE INSERT OR UPDATE ON public.hour_entries
  FOR EACH ROW EXECUTE FUNCTION app.hour_entries_guard();
CREATE TRIGGER hour_entries_timestamps BEFORE INSERT OR UPDATE ON public.hour_entries
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
