-- =====================================================================================
-- Stage 12.12 (part 2): training hours removed completely; practical courses; opening a file
-- no longer completes it.
--
-- Decisions (user, 2026-12-12):
--   * Every hours feature is removed from the app. Old hour records are KEPT (no table, column
--     or row is dropped or deleted): the hour_entries table and its rows stay for history and
--     for certificates already issued. The app role can no longer read them, and the hours
--     functions the app used are removed.
--   * New "practical" courses (courses.is_practical). A practical course is never completed
--     automatically from its materials; it is marked complete by hand by the people who may
--     record completions (app.can_record_completion: owner/admin/coordinator, or an assessor
--     assigned as trainer to the learner's cohort). A normal course (and its modules) can no
--     longer be marked complete by hand: it completes from its materials.
--   * Opening a material never completes it: a file is completed when the learner presses
--     "Mark as done" after opening it (event 'marked_done'); a video when watched to the end.
--     Completions recorded before this migration are kept.
-- =====================================================================================

ALTER TABLE "courses" ADD COLUMN "is_practical" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- Coordinators/admins/owners set the flag on the course page (the existing courses_update
-- policy and app.courses_guard still apply).
GRANT UPDATE (is_practical) ON public.courses TO credentialtrack_app;

-- --------------------------------------------------- 1. training hours: no app access left
-- The data stays; only the app's way in is removed. (INSERT was revoked in 0042; UPDATE and
-- DELETE were never granted.)
DROP POLICY hour_entries_select ON public.hour_entries;
REVOKE SELECT ON public.hour_entries FROM credentialtrack_app;

SET ROLE credentialtrack_rls;
-- The hours functions the app called (learner withdraw/edit, staff review/revoke/reviewers,
-- history, reports). Nothing else calls them (checked: only hours_entry_history used
-- hours_audit_safe_details). Kept: app.hour_entries_guard and the progress triggers (they only
-- run on writes, which the app can no longer make) and app.learner_can_view_hours (a general
-- "is this the learner's own current enrollment" helper used by other features).
DROP FUNCTION app.hours_withdraw(uuid, uuid);
DROP FUNCTION app.hours_review(uuid, uuid, public.hour_entry_status, text);
DROP FUNCTION app.hours_edit(uuid, uuid, date, integer, text, public.hour_category);
DROP FUNCTION app.hours_reviewer_options(uuid, uuid);
DROP FUNCTION app.hours_assign_reviewer(uuid, uuid, uuid);
DROP FUNCTION app.hours_revoke_approval(uuid, uuid, text);
DROP FUNCTION app.hours_entry_history(uuid, uuid);
DROP FUNCTION app.hours_audit_safe_details(jsonb);
DROP FUNCTION app.my_hours_entry_history(uuid, uuid);
DROP FUNCTION app.my_hour_reviewer_names(uuid, uuid[]);
DROP FUNCTION app.report_hours_summary(uuid, uuid, uuid, text, text, text, integer, integer);
DROP FUNCTION app.report_hours_entries(uuid, uuid, uuid, text, text, text, date, date, date,
                                       date, text, integer, integer);

-- The hours report exports: old export rows keep their type (history), new ones are refused.
CREATE FUNCTION app.report_exports_no_hours_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.report_type::text IN ('hours_summary', 'hours_entries') THEN
    RAISE EXCEPTION 'Training hours reports are no longer available' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.report_exports_no_hours_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.report_exports_no_hours_guard() TO credentialtrack_owner;

-- ------------------------------------------------- 2. practical courses never auto-complete
-- Same as drizzle/0042, plus: false for a practical course (its trainer marks it complete).
CREATE OR REPLACE FUNCTION app.materials_all_completed(p_org_id uuid, p_user_id uuid,
                                                       p_course_id uuid, p_module_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT NOT EXISTS (SELECT 1 FROM public.courses co
                        WHERE co.organization_id = p_org_id AND co.id = p_course_id
                          AND co.is_practical)
       AND (SELECT count(*) > 0 AND bool_and(mp.completed_at IS NOT NULL)
              FROM public.materials m
              LEFT JOIN public.material_progress mp
                ON mp.organization_id = m.organization_id AND mp.material_id = m.id
               AND mp.user_id = p_user_id
             WHERE m.organization_id = p_org_id
               AND m.course_id = p_course_id
               AND (p_module_id IS NULL OR m.module_id = p_module_id)
               AND m.status = 'available'
               AND app.learner_can_view_material(p_org_id, m.id)) $$;

-- ------------------------------------------- 3. opening a material never completes it
-- Same contract as drizzle/0042. p_event:
--   'opened'        the material was opened through /materials/{id}/open (never completes);
--   'video_watched' the player reached the end of a VIDEO (completes a video only);
--   'marked_done'   the learner pressed "Mark as done" on a FILE they opened before (completes
--                   a file only; nothing is recorded when it was never opened).
-- Returns the material's completed_at after the call (NULL: not completed, or nothing recorded
-- because the caller may not open this material now).
CREATE OR REPLACE FUNCTION app.record_material_progress(p_org_id uuid, p_material_id uuid,
                                                        p_event text)
  RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_video boolean;
  v_complete boolean;
  v_opened timestamptz;
  v_before timestamptz;
  v_done timestamptz;
BEGIN
  IF p_event IS NULL OR p_event NOT IN ('opened', 'video_watched', 'marked_done') THEN
    RAISE EXCEPTION 'Unknown material progress event' USING ERRCODE = '22023';
  END IF;
  IF v_user IS NULL OR p_org_id IS NULL OR p_material_id IS NULL
     OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR NOT app.learner_can_view_material(p_org_id, p_material_id) THEN
    RETURN NULL;
  END IF;
  SELECT mt.mime_type LIKE 'video/%' INTO v_video FROM public.materials mt
   WHERE mt.organization_id = p_org_id AND mt.id = p_material_id;

  SELECT mp.first_opened_at, mp.completed_at INTO v_opened, v_before
    FROM public.material_progress mp
   WHERE mp.organization_id = p_org_id AND mp.user_id = v_user
     AND mp.material_id = p_material_id;

  IF p_event = 'marked_done' THEN
    -- Only a file, and only after it was opened.
    IF v_video OR v_opened IS NULL THEN
      RETURN v_before;
    END IF;
    v_complete := true;
  ELSIF p_event = 'video_watched' THEN
    v_complete := v_video;
  ELSE
    v_complete := false;
  END IF;

  INSERT INTO public.material_progress AS mp
         (organization_id, user_id, material_id, first_opened_at, completed_at)
  VALUES (p_org_id, v_user, p_material_id, now(), CASE WHEN v_complete THEN now() END)
  ON CONFLICT (organization_id, user_id, material_id) DO UPDATE
     SET completed_at = COALESCE(mp.completed_at, EXCLUDED.completed_at)
  RETURNING mp.completed_at INTO v_done;

  IF v_before IS NULL AND v_done IS NOT NULL THEN
    PERFORM app.material_auto_complete(p_org_id, p_material_id);
  END IF;
  RETURN v_done;
END $$;

-- ------------------------------------------ 4. manual completion only for practical courses
-- Same as drizzle/0015, plus (on INSERT): a completion recorded by someone other than the
-- learner (staff, by hand) is allowed only for a PRACTICAL course or a module of one; a
-- completion recorded as the learner (the automatic one from materials) never for a practical
-- course. Who may record at all is unchanged (completions_insert policy +
-- app.can_record_completion).
CREATE OR REPLACE FUNCTION app.completions_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_enrollment record;
  v_course record;
  v_module_status public.program_status;
  v_enrollment_status public.enrollment_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'A new completion must be active' USING ERRCODE = '23514';
    END IF;
    IF NEW.kind NOT IN ('course', 'module') THEN
      RAISE EXCEPTION 'A completion must be for a course or a module' USING ERRCODE = '23514';
    END IF;
    -- Who and when always come from here, never from the statement.
    NEW.recorded_by_user_id := app.current_user_id();
    NEW.recorded_at := now();
    NEW.revoked_by_user_id := NULL;
    NEW.revoked_at := NULL;

    SELECT e.status, e.user_id, c.program_id INTO v_enrollment
      FROM public.enrollments e
      JOIN public.cohorts c ON c.organization_id = e.organization_id AND c.id = e.cohort_id
     WHERE e.organization_id = NEW.organization_id AND e.id = NEW.enrollment_id
       FOR SHARE OF e;
    -- Not found: the foreign key reports it (23503).
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
    -- The learner is always the enrollment's learner.
    NEW.learner_user_id := v_enrollment.user_id;
    IF v_enrollment.status <> 'active' THEN
      RAISE EXCEPTION 'Completions can only be recorded for active enrollments'
        USING ERRCODE = '23514';
    END IF;

    SELECT co.program_id, co.status, co.is_practical INTO v_course FROM public.courses co
     WHERE co.organization_id = NEW.organization_id AND co.id = NEW.course_id;
    IF FOUND THEN
      IF v_course.program_id <> v_enrollment.program_id THEN
        RAISE EXCEPTION 'This course is not part of the cohort''s program' USING ERRCODE = '23514';
      END IF;
      IF v_course.status = 'archived' THEN
        RAISE EXCEPTION 'Archived courses cannot be completed' USING ERRCODE = '23514';
      END IF;
      IF NEW.recorded_by_user_id IS DISTINCT FROM v_enrollment.user_id THEN
        IF NOT v_course.is_practical THEN
          RAISE EXCEPTION 'Only practical courses can be marked complete by hand'
            USING ERRCODE = '23514';
        END IF;
      ELSIF v_course.is_practical THEN
        RAISE EXCEPTION 'Practical courses are marked complete by the trainer'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.kind = 'module' THEN
      SELECT m.status INTO v_module_status FROM public.modules m
       WHERE m.organization_id = NEW.organization_id AND m.id = NEW.module_id;
      -- The module belongs to NEW.course_id: completions_module_fk.
      IF v_module_status = 'archived' THEN
        RAISE EXCEPTION 'Archived modules cannot be completed' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only active -> revoked; everything else is fixed.
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id
     OR NEW.learner_user_id IS DISTINCT FROM OLD.learner_user_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.course_id IS DISTINCT FROM OLD.course_id
     OR NEW.module_id IS DISTINCT FROM OLD.module_id
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.recorded_by_user_id IS DISTINCT FROM OLD.recorded_by_user_id
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
    RAISE EXCEPTION 'A completion''s details cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'Revoked completions cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'active' THEN
    -- Nothing changes (e.g. a no-op UPDATE).
    NEW.revoked_by_user_id := OLD.revoked_by_user_id;
    NEW.revoked_at := OLD.revoked_at;
    RETURN NEW;
  END IF;
  -- Completed or withdrawn enrollments are frozen, their completions too (see drizzle/0015).
  SELECT e.status INTO v_enrollment_status FROM public.enrollments e
   WHERE e.organization_id = NEW.organization_id AND e.id = NEW.enrollment_id
     FOR SHARE;
  IF v_enrollment_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Completions of completed or withdrawn enrollments cannot be changed'
      USING ERRCODE = '23514';
  END IF;
  NEW.revoked_by_user_id := app.current_user_id();
  NEW.revoked_at := now();
  RETURN NEW;
END $$;
RESET ROLE;

CREATE TRIGGER report_exports_no_hours BEFORE INSERT ON public.report_exports
  FOR EACH ROW EXECUTE FUNCTION app.report_exports_no_hours_guard();
