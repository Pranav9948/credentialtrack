-- Custom SQL migration file, put your code below! --
-- =====================================================================================
-- Approval permissions (Stage 10.3).
--
-- Who may approve or reject hours (enforced HERE, in the database):
--   owner, admin, coordinator   any entry of the organization
--   assessor                    only entries of cohorts where they are an ACTIVE trainer
--                               (cohort_trainers, Stage 7.6 - assignments end automatically when
--                               the person stops being an active assessor, see 0013)
--   nobody                      their own entries (unchanged)
-- Same rule as recording completions (app.can_record_completion, 0015), kept as its own
-- function so the two can evolve separately. Viewing hours is unchanged (enrollments:view).
-- =====================================================================================

SET ROLE credentialtrack_rls;

-- May the CALLING user approve/reject hours on this enrollment's entries? Always false for an
-- enrollment that is not in this organization (for every role).
CREATE FUNCTION app.can_review_hours(p_org_id uuid, p_enrollment_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT p_org_id = app.current_org_id()
           AND EXISTS (SELECT 1 FROM public.enrollments e0
                        WHERE e0.organization_id = p_org_id AND e0.id = p_enrollment_id)
           AND (app.has_org_role(p_org_id,
                  ARRAY['owner', 'admin', 'coordinator']::public.member_role[])
                OR (app.has_org_role(p_org_id, ARRAY['assessor']::public.member_role[])
                    AND EXISTS (SELECT 1
                                  FROM public.enrollments e
                                  JOIN public.cohort_trainers t
                                    ON t.organization_id = e.organization_id
                                   AND t.cohort_id = e.cohort_id
                                 WHERE e.organization_id = p_org_id
                                   AND e.id = p_enrollment_id
                                   AND t.user_id = app.current_user_id()
                                   AND t.status = 'active'))) $$;

REVOKE ALL ON FUNCTION app.can_review_hours(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_review_hours(uuid, uuid) TO credentialtrack_app;

-- app.hours_review, as in 0009, plus the trainer rule (checked under the entry lock, after the
-- self-review check so that message stays the same).
CREATE OR REPLACE FUNCTION app.hours_review(p_org_id uuid, p_entry_id uuid,
                                            p_decision public.hour_entry_status, p_note text)
  RETURNS uuid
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
  IF NOT app.can_review_hours(p_org_id, v_old.enrollment_id) THEN
    RAISE EXCEPTION 'You can only review hours for cohorts where you are an assigned trainer'
      USING ERRCODE = '42501';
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

-- The guard (as in 0019): reviewing now also requires app.can_review_hours, so no direct UPDATE
-- can bypass the trainer rule either.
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
    -- Stage 10.3: assessors only for cohorts where they are an active trainer.
    IF NOT app.can_review_hours(OLD.organization_id, OLD.enrollment_id) THEN
      RAISE EXCEPTION 'You can only review hours for cohorts where you are an assigned trainer'
        USING ERRCODE = '42501';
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

RESET ROLE;
