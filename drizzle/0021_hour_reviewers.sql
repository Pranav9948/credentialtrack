ALTER TABLE "hour_entries" ADD COLUMN "assigned_reviewer_user_id" uuid;--> statement-breakpoint
ALTER TABLE "hour_entries" ADD CONSTRAINT "hour_entries_assigned_reviewer_user_id_users_id_fk" FOREIGN KEY ("assigned_reviewer_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
-- =====================================================================================
-- Assigning a reviewer (Stage 10.4).
--
-- assigned_reviewer_user_id: the trainer the entry is routed to ("Assigned to me" queue). It does
-- NOT limit who may review: app.can_review_hours (0020) still decides that for everyone.
--   - set by the LEARNER when logging (INSERT): must be an ACTIVE trainer of the entry's cohort
--   - changed only by owner/admin/coordinator, only while SUBMITTED, through
--     app.hours_assign_reviewer (audited as hours.reviewer_assigned) - or cleared (NULL)
--   - never changed by the learner's edit, by withdrawing or by reviewing (guard)
--   - when the trainer's assignment ends, the app SHOWS the entry as unassigned (the stored id is
--     kept as history; it is only "effective" while the trainer assignment is active)
-- Learners cannot read cohort_trainers (staff-only RLS), so the choices for their picker come
-- from app.hours_reviewer_options (their own loggable enrollment only).
-- =====================================================================================

GRANT UPDATE (assigned_reviewer_user_id) ON public.hour_entries TO credentialtrack_rls;

SET ROLE credentialtrack_rls;

-- Is p_user an ACTIVE trainer of the cohort of this enrollment (in this organization)?
CREATE FUNCTION app.is_active_cohort_trainer(p_org_id uuid, p_enrollment_id uuid, p_user_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1
                         FROM public.enrollments e
                         JOIN public.cohort_trainers t
                           ON t.organization_id = e.organization_id AND t.cohort_id = e.cohort_id
                        WHERE e.organization_id = p_org_id
                          AND e.id = p_enrollment_id
                          AND t.user_id = p_user_id
                          AND t.status = 'active') $$;

-- The reviewers a caller may choose for an enrollment: its cohort's ACTIVE trainers. For the
-- calling learner's own LOGGABLE enrollment, or for staff of the organization. Empty otherwise.
CREATE FUNCTION app.hours_reviewer_options(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (user_id uuid, name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT t.user_id, u.name::text
          FROM public.enrollments e
          JOIN public.cohort_trainers t
            ON t.organization_id = e.organization_id AND t.cohort_id = e.cohort_id
          JOIN public.users u ON u.id = t.user_id
         WHERE p_org_id = app.current_org_id()
           AND e.organization_id = p_org_id
           AND e.id = p_enrollment_id
           AND t.status = 'active'
           AND (app.learner_can_log_hours(p_org_id, p_enrollment_id)
                OR app.has_org_role(p_org_id,
                     ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]))
         ORDER BY u.name, t.user_id $$;

-- Owner/admin/coordinator (re)assign the reviewer of a SUBMITTED entry, or clear it (NULL).
-- Returns the entry id, or NULL if the caller may not do this / the entry is not in the
-- organization. Locks: the entry only (like hours_review). Audit: hours.reviewer_assigned.
CREATE FUNCTION app.hours_assign_reviewer(p_org_id uuid, p_entry_id uuid, p_reviewer_user_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_old record;
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_old FROM public.hour_entries h
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_old.status <> 'submitted' THEN
    RAISE EXCEPTION 'Only submitted hour entries can be changed' USING ERRCODE = '23514';
  END IF;
  -- Checked before the "nothing to change" shortcut, so re-assigning someone whose trainer
  -- assignment has ended is refused, not silently accepted. (The guard checks again.)
  IF p_reviewer_user_id IS NOT NULL AND (
       p_reviewer_user_id = v_old.learner_user_id
       OR NOT app.is_active_cohort_trainer(p_org_id, v_old.enrollment_id, p_reviewer_user_id)) THEN
    RAISE EXCEPTION 'The reviewer must be an active trainer of this cohort' USING ERRCODE = '23514';
  END IF;
  IF p_reviewer_user_id IS NOT DISTINCT FROM v_old.assigned_reviewer_user_id THEN
    RETURN p_entry_id; -- nothing to change, nothing to audit
  END IF;
  UPDATE public.hour_entries h SET assigned_reviewer_user_id = p_reviewer_user_id
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'hours.reviewer_assigned', 'hour_entry', p_entry_id::text,
          jsonb_build_object('entryId', p_entry_id, 'enrollmentId', v_old.enrollment_id,
                             'learnerUserId', v_old.learner_user_id,
                             'reviewerUserId', p_reviewer_user_id,
                             'previousReviewerUserId', v_old.assigned_reviewer_user_id));
  RETURN p_entry_id;
END $$;

REVOKE ALL ON FUNCTION app.is_active_cohort_trainer(uuid, uuid, uuid),
  app.hours_reviewer_options(uuid, uuid), app.hours_assign_reviewer(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.hours_reviewer_options(uuid, uuid),
  app.hours_assign_reviewer(uuid, uuid, uuid) TO credentialtrack_app;
-- (is_active_cohort_trainer: only used inside the guard and the functions above.)

-- The guard (as in 0020) plus the reviewer rules.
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
    -- Stage 10.4: an optional reviewer must be an active trainer of this cohort.
    IF NEW.assigned_reviewer_user_id IS NOT NULL AND (
         NEW.assigned_reviewer_user_id = NEW.learner_user_id
         OR NOT app.is_active_cohort_trainer(NEW.organization_id, NEW.enrollment_id,
                                              NEW.assigned_reviewer_user_id)) THEN
      RAISE EXCEPTION 'The reviewer must be an active trainer of this cohort' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE (only inside app.hours_edit / hours_withdraw / hours_review / hours_assign_reviewer)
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

  -- Stage 10.4: (re)assigning the reviewer - nothing else may change in the same statement, only
  -- owner/admin/coordinator, and only to an active trainer of the cohort (or NULL).
  IF NEW.assigned_reviewer_user_id IS DISTINCT FROM OLD.assigned_reviewer_user_id THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.activity_date IS DISTINCT FROM OLD.activity_date
       OR NEW.minutes IS DISTINCT FROM OLD.minutes
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.review_note IS DISTINCT FROM OLD.review_note THEN
      RAISE EXCEPTION 'The reviewer can only be changed on its own' USING ERRCODE = '23514';
    END IF;
    IF app.current_user_id() IS NULL OR NOT app.has_org_role(OLD.organization_id,
         ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
      RAISE EXCEPTION 'Only coordinators, admins and owners can assign reviewers'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.assigned_reviewer_user_id IS NOT NULL AND (
         NEW.assigned_reviewer_user_id = OLD.learner_user_id
         OR NOT app.is_active_cohort_trainer(OLD.organization_id, OLD.enrollment_id,
                                              NEW.assigned_reviewer_user_id)) THEN
      RAISE EXCEPTION 'The reviewer must be an active trainer of this cohort' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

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
