-- =====================================================================================
-- Stage 12.12: retire learner-logged training hours; courses complete from materials;
-- assessments only after the required courses.
--
-- Decisions (user, 2026-12-12):
--   * Learners can no longer log or edit training hours (they could be faked). Existing hour
--     records are KEPT untouched (history, issued certificates); nothing is deleted.
--   * Hours requirements (min_hours, category_hours) are archived and can never be active again
--     (credential_requirements_no_hours). Certificates already issued are not changed.
--   * A course (or module) is completed automatically when the learner has completed every
--     material of it they can open (drizzle/0041 material progress). It is a normal completion
--     row (recorded by the learner, note says automatic) so eligibility, progress, reports and
--     certificates work unchanged. Staff can still record or revoke completions by hand.
--   * An assessment attempt can only be recorded when the learner is ready: the assessment's
--     course is completed, or - for an assessment without a course - every active course and
--     module requirement of the program is completed (trigger on assessment_attempts).
-- =====================================================================================

-- --------------------------------------------- 1. archive hours requirements (with audit)
SET ROLE credentialtrack_rls;
WITH archived AS (
  UPDATE public.credential_requirements r
     SET status = 'archived'
   WHERE r.status = 'active' AND r.kind::text IN ('min_hours', 'category_hours')
  RETURNING r.id, r.organization_id, r.program_id, r.kind::text AS kind
)
INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                 details)
SELECT a.organization_id, NULL, 'requirement.removed', 'credential_requirement', a.id,
       jsonb_build_object('programId', a.program_id, 'kind', a.kind,
                          'reason', 'training-hours-retired')
  FROM archived a;
RESET ROLE;
--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_no_hours" CHECK ("credential_requirements"."status" = 'archived' OR "credential_requirements"."kind"::text NOT IN ('min_hours', 'category_hours'));
--> statement-breakpoint
-- ------------------------------------------- 2. learners can no longer log or edit hours
-- New entries: the only insert path was this learner policy (and the INSERT privilege).
DROP POLICY hour_entries_insert ON public.hour_entries;
REVOKE INSERT ON public.hour_entries FROM credentialtrack_app;
-- Edits of submitted entries: app.hours_edit is no longer executable (below, as its owner).
-- (Withdrawing a learner's own pending entry, and staff review/revocation of existing entries,
--  still work: they only lower or check what already exists.)

-- ---------------------------------------------------------- 3. privileges for the helpers
GRANT INSERT ON public.completions TO credentialtrack_rls;
GRANT SELECT ON public.assessments, public.material_progress TO credentialtrack_rls;

SET ROLE credentialtrack_rls;

-- Edits of submitted hour entries went through this function only (owned by this role).
REVOKE EXECUTE ON FUNCTION app.hours_edit(uuid, uuid, date, integer, text, public.hour_category)
  FROM credentialtrack_app;

-- Has this learner completed every material of this course (or of one module of it) that they
-- may open now? False when there is no such material (nothing to complete automatically).
CREATE FUNCTION app.materials_all_completed(p_org_id uuid, p_user_id uuid, p_course_id uuid,
                                            p_module_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT count(*) > 0 AND bool_and(mp.completed_at IS NOT NULL)
      FROM public.materials m
      LEFT JOIN public.material_progress mp
        ON mp.organization_id = m.organization_id AND mp.material_id = m.id
       AND mp.user_id = p_user_id
     WHERE m.organization_id = p_org_id
       AND m.course_id = p_course_id
       AND (p_module_id IS NULL OR m.module_id = p_module_id)
       AND m.status = 'available'
       AND app.learner_can_view_material(p_org_id, m.id) $$;

-- Records the automatic course / module completions for the CALLING learner after one of their
-- materials became completed: for each of their ACTIVE enrollments in the material's program
-- (current membership). Never twice (active completion exists -> nothing); a completion staff
-- revoked is only recreated when another material of it is completed later. Audit:
-- completion.recorded with source 'materials'.
CREATE FUNCTION app.material_auto_complete(p_org_id uuid, p_material_id uuid)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_mt record;
  v_enr record;
  v_id uuid;
  v_kind text;
BEGIN
  SELECT m.program_id, m.course_id, m.module_id INTO v_mt
    FROM public.materials m
   WHERE m.organization_id = p_org_id AND m.id = p_material_id;
  IF NOT FOUND OR v_user IS NULL THEN
    RETURN;
  END IF;
  FOR v_enr IN
    SELECT e.id FROM public.enrollments e
      JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
     WHERE e.organization_id = p_org_id AND e.user_id = v_user AND e.status = 'active'
       AND k.program_id = v_mt.program_id
       AND app.learner_can_view_hours(p_org_id, e.id)
  LOOP
    FOREACH v_kind IN ARRAY ARRAY['module', 'course'] LOOP
      CONTINUE WHEN v_kind = 'module' AND v_mt.module_id IS NULL;
      CONTINUE WHEN NOT app.materials_all_completed(
        p_org_id, v_user, v_mt.course_id, CASE WHEN v_kind = 'module' THEN v_mt.module_id END);
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM public.completions c
         WHERE c.organization_id = p_org_id AND c.enrollment_id = v_enr.id
           AND c.status = 'active' AND c.kind::text = v_kind AND c.course_id = v_mt.course_id
           AND (v_kind = 'course' OR c.module_id = v_mt.module_id));
      BEGIN
        -- The guard sets learner, recorder (the learner) and time, and checks the enrollment.
        INSERT INTO public.completions (organization_id, enrollment_id, learner_user_id, kind,
                                        course_id, module_id, note)
        VALUES (p_org_id, v_enr.id, v_user, v_kind::public.requirement_kind, v_mt.course_id,
                CASE WHEN v_kind = 'module' THEN v_mt.module_id END,
                'Completed automatically: all materials completed')
        RETURNING id INTO v_id;
        INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                         target_id, details)
        VALUES (p_org_id, v_user, 'completion.recorded', 'completion', v_id,
                jsonb_build_object('enrollmentId', v_enr.id, 'learnerUserId', v_user,
                                   'kind', v_kind, 'courseId', v_mt.course_id,
                                   'moduleId', CASE WHEN v_kind = 'module' THEN v_mt.module_id END,
                                   'source', 'materials'));
      EXCEPTION WHEN unique_violation THEN
        NULL; -- recorded at the same moment by another request (or by staff): nothing to do
      END;
    END LOOP;
  END LOOP;
END $$;

-- Same contract as drizzle/0041; now also triggers the automatic completions when a material
-- BECOMES completed in this call.
CREATE OR REPLACE FUNCTION app.record_material_progress(p_org_id uuid, p_material_id uuid,
                                                        p_event text)
  RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_mime text;
  v_complete boolean;
  v_before timestamptz;
  v_done timestamptz;
BEGIN
  IF p_event IS NULL OR p_event NOT IN ('opened', 'video_watched') THEN
    RAISE EXCEPTION 'Unknown material progress event' USING ERRCODE = '22023';
  END IF;
  IF v_user IS NULL OR p_org_id IS NULL OR p_material_id IS NULL
     OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR NOT app.learner_can_view_material(p_org_id, p_material_id) THEN
    RETURN NULL;
  END IF;
  SELECT mt.mime_type INTO v_mime FROM public.materials mt
   WHERE mt.organization_id = p_org_id AND mt.id = p_material_id;
  -- Files are done once opened; a video only when it was watched to the end.
  v_complete := v_mime NOT LIKE 'video/%' OR p_event = 'video_watched';

  SELECT mp.completed_at INTO v_before FROM public.material_progress mp
   WHERE mp.organization_id = p_org_id AND mp.user_id = v_user
     AND mp.material_id = p_material_id;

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

-- Is this enrollment ready for this assessment? With a course: that course is completed (active
-- completion). Without: every ACTIVE course and module requirement of the program is completed.
-- Internal (no app grant): the trigger below and app.assessment_readiness use it.
CREATE FUNCTION app.assessment_ready(p_org_id uuid, p_enrollment_id uuid, p_assessment_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT CASE
             WHEN a.course_id IS NOT NULL THEN EXISTS (
               SELECT 1 FROM public.completions c
                WHERE c.organization_id = p_org_id AND c.enrollment_id = p_enrollment_id
                  AND c.status = 'active' AND c.kind::text = 'course'
                  AND c.course_id = a.course_id)
             ELSE NOT EXISTS (
               SELECT 1 FROM public.credential_requirements r
                WHERE r.organization_id = p_org_id AND r.program_id = a.program_id
                  AND r.status = 'active' AND r.kind::text IN ('course', 'module')
                  AND NOT EXISTS (
                    SELECT 1 FROM public.completions c
                     WHERE c.organization_id = p_org_id AND c.enrollment_id = p_enrollment_id
                       AND c.status = 'active' AND c.kind::text = r.kind::text
                       AND c.course_id = r.course_id
                       AND (r.kind::text = 'course' OR c.module_id = r.module_id)))
           END
      FROM public.assessments a
     WHERE a.organization_id = p_org_id AND a.id = p_assessment_id $$;

-- Readiness of every assessment of an enrollment's program, for the people who may see that
-- enrollment: staff of the organization, or the enrollment's own learner (current membership).
-- Anyone else (or another organization) gets no rows.
CREATE FUNCTION app.assessment_readiness(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (assessment_id uuid, ready boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT a.id, COALESCE(app.assessment_ready(p_org_id, p_enrollment_id, a.id), false)
      FROM public.enrollments e
      JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
      JOIN public.assessments a
        ON a.organization_id = k.organization_id AND a.program_id = k.program_id
     WHERE p_org_id = app.current_org_id()
       AND e.organization_id = p_org_id AND e.id = p_enrollment_id
       AND (app.has_org_role(p_org_id,
              ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
            OR (e.user_id = app.current_user_id()
                AND app.learner_can_view_hours(p_org_id, e.id))) $$;

CREATE FUNCTION app.assessment_attempts_ready_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  IF NOT COALESCE(app.assessment_ready(NEW.organization_id, NEW.enrollment_id,
                                       NEW.assessment_id), false) THEN
    RAISE EXCEPTION 'The learner must complete the required courses before this assessment'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.materials_all_completed(uuid, uuid, uuid, uuid),
  app.material_auto_complete(uuid, uuid), app.assessment_ready(uuid, uuid, uuid),
  app.assessment_readiness(uuid, uuid), app.assessment_attempts_ready_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.assessment_readiness(uuid, uuid) TO credentialtrack_app;
GRANT EXECUTE ON FUNCTION app.assessment_attempts_ready_guard() TO credentialtrack_owner;
RESET ROLE;

CREATE TRIGGER assessment_attempts_ready BEFORE INSERT ON public.assessment_attempts
  FOR EACH ROW EXECUTE FUNCTION app.assessment_attempts_ready_guard();
