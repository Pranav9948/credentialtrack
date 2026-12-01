-- =====================================================================================
-- A learner's own progress requirements (Stage 8.4)
--
-- Learners cannot read credential_requirements, courses or modules (0011, 0012: staff-only
-- policies) - and that stays so: NO policy is changed here. Instead one narrow trusted function
-- returns the ACTIVE requirements behind ONE enrollment, only when that enrollment is the
-- CALLING learner's own and visible to them (app.learner_can_view_hours, 0009: their current
-- membership, role learner, active organization, inside app.org_id). Everyone else - staff,
-- other learners, an earlier membership, another organization - gets no rows.
--
-- Same pattern as the hours helpers: owned by the RLS helper role, SECURITY DEFINER, fixed
-- search_path, fully qualified names, EXECUTE only for the app role.
-- =====================================================================================

-- The helper role reads requirements here (it already reads enrollments, cohorts, courses and
-- modules; its row access is the 0014 helper policy).
GRANT SELECT ON public.credential_requirements TO credentialtrack_rls;

SET ROLE credentialtrack_rls;

CREATE FUNCTION app.my_progress_requirements(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (
    id uuid,
    kind public.requirement_kind,
    min_minutes integer,
    course_id uuid,
    course_name text,
    module_id uuid,
    module_name text
  )
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT r.id, r.kind, r.min_minutes,
           r.course_id, c.name::text, r.module_id, m.name::text
      FROM public.enrollments e
      JOIN public.cohorts co
        ON co.organization_id = e.organization_id AND co.id = e.cohort_id
      JOIN public.credential_requirements r
        ON r.organization_id = co.organization_id AND r.program_id = co.program_id
      LEFT JOIN public.courses c
        ON c.organization_id = r.organization_id AND c.id = r.course_id
      LEFT JOIN public.modules m
        ON m.organization_id = r.organization_id AND m.id = r.module_id
     WHERE app.learner_can_view_hours(p_org_id, p_enrollment_id)
       AND e.organization_id = p_org_id
       AND e.id = p_enrollment_id
       AND r.status = 'active'
     ORDER BY CASE r.kind WHEN 'min_hours' THEN 0 WHEN 'course' THEN 1 ELSE 2 END,
              c.position, m.position, r.id $$;

REVOKE ALL ON FUNCTION app.my_progress_requirements(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.my_progress_requirements(uuid, uuid) TO credentialtrack_app;

RESET ROLE;
