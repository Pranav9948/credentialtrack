CREATE TYPE "public"."hour_category" AS ENUM('classroom', 'practical', 'online', 'supervised_placement', 'other');--> statement-breakpoint
ALTER TABLE "hour_entries" ADD COLUMN "category" "hour_category" DEFAULT 'other' NOT NULL;
--> statement-breakpoint
-- =====================================================================================
-- Hour categories (Stage 10.2). The column above gives every existing entry 'other'.
--
-- Rules (same lifecycle as the other details, drizzle/0009_hour_entries.sql):
--   - a learner chooses the category when logging (INSERT; unchanged policy, the enum and
--     NOT NULL make it a valid value) or changes it with app.hours_edit while the entry is
--     SUBMITTED - nobody else, never after review/withdrawal
--   - withdrawing or reviewing can never change it (guard)
-- The app role still has no UPDATE privilege on hour_entries: changes go through
-- app.hours_edit (security definer, owned by the RLS helper role), which now takes a category.
-- No category-specific hour requirements (decision 1): progress is unchanged.
-- =====================================================================================

-- The definer functions (owned by the RLS helper role) may now set the category.
GRANT UPDATE (category) ON public.hour_entries TO credentialtrack_rls;

SET ROLE credentialtrack_rls;

-- The guard, as in 0009, plus: the category is a "detail" - fixed when withdrawing or reviewing.
CREATE OR REPLACE FUNCTION app.hour_entries_guard() RETURNS trigger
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
         OR NEW.description IS DISTINCT FROM OLD.description
         OR NEW.category IS DISTINCT FROM OLD.category THEN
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
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.category IS DISTINCT FROM OLD.category THEN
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

-- app.hours_edit with a category (NULL keeps the current value). Same checks, locks and audit as
-- in 0009; the old five-argument version is replaced so there is exactly one way to edit.
DROP FUNCTION app.hours_edit(uuid, uuid, date, integer, text);
CREATE FUNCTION app.hours_edit(p_org_id uuid, p_entry_id uuid, p_activity_date date,
                               p_minutes integer, p_description text,
                               p_category public.hour_category) RETURNS uuid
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
  IF p_category IS NOT NULL AND p_category IS DISTINCT FROM v_old.category THEN
    v_fields := array_append(v_fields, 'category');
  END IF;
  IF cardinality(v_fields) = 0 THEN
    RETURN p_entry_id; -- nothing to change, nothing to audit
  END IF;
  UPDATE public.hour_entries h
     SET activity_date = COALESCE(p_activity_date, h.activity_date),
         minutes = COALESCE(p_minutes, h.minutes),
         description = COALESCE(p_description, h.description),
         category = COALESCE(p_category, h.category)
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id;
  -- Never the description: it may contain personal details. The category is not personal.
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'hours.updated', 'hour_entry', p_entry_id::text,
          jsonb_build_object('entryId', p_entry_id, 'enrollmentId', v_enrollment_id,
                             'learnerUserId', v_old.learner_user_id,
                             'minutes', COALESCE(p_minutes, v_old.minutes),
                             'category', COALESCE(p_category, v_old.category),
                             'fields', to_jsonb(v_fields)));
  RETURN p_entry_id;
END $$;

REVOKE ALL ON FUNCTION app.hours_edit(uuid, uuid, date, integer, text, public.hour_category)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.hours_edit(uuid, uuid, date, integer, text, public.hour_category)
  TO credentialtrack_app;
RESET ROLE;
