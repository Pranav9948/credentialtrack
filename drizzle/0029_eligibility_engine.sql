-- Stage 11.5: eligibility engine. PostgreSQL decides; the application only explains.
-- Design: docs/stage-11-design.md section 17 and decision 8 (section 20).
--
-- app.evaluate_eligibility(org, enrollment) evaluates every ACTIVE requirement of the
-- enrollment's programme (through its cohort) from database rows only, and returns ONE ROW PER
-- REQUIREMENT. Every row also carries the enrollment-level result (status, eligible, reason).
-- A programme without active requirements gives ONE row whose requirement columns are NULL.
-- Unauthorized callers, a wrong organization or an unknown enrollment get NO rows.
--
-- Values are whole numbers so the comparison is exact (no floating point):
--   kind                         current_value                             required_value
--   min_hours                    approved minutes of the enrollment        min_minutes
--   category_hours               approved minutes in hour_category         min_minutes
--   pass_assessment              1 if a recorded (non-voided) passing      1
--                                attempt of the assessment exists, else 0
--   course / module              1 if an ACTIVE completion of exactly       1
--                                that course / module exists, else 0
--   minimum_programme_duration   elapsed milliseconds since enrollments.    min_days * 86 400 000
--                                created_at, to now() (both truncated to
--                                whole milliseconds), never negative
--   met = current_value >= required_value
--
-- Approved hours: status 'approved' only (submitted, rejected, withdrawn and revoked never count).
-- Attempts: status 'recorded' AND passed (PostgreSQL's generated column, Stage 11.3).
-- Every count is restricted to the SAME organization, enrollment and learner.
-- Duration: exact 24-hour days of elapsed time (timestamptz subtraction: no time zone, no
-- calendar days); the clock is the transaction's now(). Truncating both instants to whole
-- milliseconds makes the boundary identical to the application's explanation (JavaScript dates
-- have millisecond precision).
--
-- Overall: eligible = status <> 'withdrawn' AND at least one active requirement AND all met.
--   reason 'withdrawn'            withdrawn enrollments are never eligible
--          'no_requirements'      nothing configured: not eligible (same as progress: "No
--                                 requirements configured", never complete)
--          'requirements_not_met' / 'eligible'
-- 'completed' enrollments are evaluated like active ones (decision 8: completion is not needed).
--
-- Who may call: staff of the CURRENT organization (owner, admin, coordinator, assessor - the
-- roles that may read enrollments and hours) for any enrollment of it; a learner only for their
-- OWN enrollment of their current membership (app.learner_can_view_hours, as for their hours and
-- progress). No names, notes, void reasons or audit data are returned.
--
-- Read-only (STABLE): the future certificate function (11.6) will call it under its own locks.

SET ROLE credentialtrack_rls;

CREATE FUNCTION app.evaluate_eligibility(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (
    enrollment_id uuid,
    enrollment_status public.enrollment_status,
    eligible boolean,
    reason text,
    requirement_id uuid,
    kind public.requirement_kind,
    met boolean,
    current_value bigint,
    required_value bigint,
    hour_category public.hour_category,
    course_id uuid,
    module_id uuid,
    assessment_id uuid
  )
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    WITH en AS (
      SELECT e.id, e.organization_id, e.user_id, e.status, e.created_at, c.program_id
        FROM public.enrollments e
        JOIN public.cohorts c
          ON c.organization_id = e.organization_id AND c.id = e.cohort_id
       WHERE p_org_id = app.current_org_id()
         AND e.organization_id = p_org_id
         AND e.id = p_enrollment_id
         AND (app.has_org_role(p_org_id,
                ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
              OR app.learner_can_view_hours(p_org_id, p_enrollment_id))
    ),
    items AS (
      SELECT r.id AS requirement_id, r.kind, r.hour_category, r.course_id, r.module_id,
             r.assessment_id,
             CASE r.kind::text
               WHEN 'min_hours' THEN
                 (SELECT coalesce(sum(h.minutes), 0)::bigint FROM public.hour_entries h
                   WHERE h.organization_id = en.organization_id AND h.enrollment_id = en.id
                     AND h.learner_user_id = en.user_id AND h.status = 'approved')
               WHEN 'category_hours' THEN
                 (SELECT coalesce(sum(h.minutes), 0)::bigint FROM public.hour_entries h
                   WHERE h.organization_id = en.organization_id AND h.enrollment_id = en.id
                     AND h.learner_user_id = en.user_id AND h.status = 'approved'
                     AND h.category = r.hour_category)
               WHEN 'pass_assessment' THEN
                 CASE WHEN EXISTS (SELECT 1 FROM public.assessment_attempts t
                                    WHERE t.organization_id = en.organization_id
                                      AND t.enrollment_id = en.id
                                      AND t.learner_user_id = en.user_id
                                      AND t.assessment_id = r.assessment_id
                                      AND t.status = 'recorded' AND t.passed)
                      THEN 1::bigint ELSE 0::bigint END
               WHEN 'course' THEN
                 CASE WHEN EXISTS (SELECT 1 FROM public.completions x
                                    WHERE x.organization_id = en.organization_id
                                      AND x.enrollment_id = en.id
                                      AND x.learner_user_id = en.user_id
                                      AND x.kind::text = 'course'
                                      AND x.course_id = r.course_id
                                      AND x.status = 'active')
                      THEN 1::bigint ELSE 0::bigint END
               WHEN 'module' THEN
                 CASE WHEN EXISTS (SELECT 1 FROM public.completions x
                                    WHERE x.organization_id = en.organization_id
                                      AND x.enrollment_id = en.id
                                      AND x.learner_user_id = en.user_id
                                      AND x.kind::text = 'module'
                                      AND x.module_id = r.module_id
                                      AND x.status = 'active')
                      THEN 1::bigint ELSE 0::bigint END
               WHEN 'minimum_programme_duration' THEN
                 greatest(
                   (extract(epoch FROM date_trunc('milliseconds', now())
                                       - date_trunc('milliseconds', en.created_at)) * 1000)::bigint,
                   0::bigint)
             END AS current_value,
             CASE r.kind::text
               WHEN 'min_hours' THEN r.min_minutes::bigint
               WHEN 'category_hours' THEN r.min_minutes::bigint
               WHEN 'minimum_programme_duration' THEN r.min_days::bigint * 86400000
               ELSE 1::bigint
             END AS required_value
        FROM en
        JOIN public.credential_requirements r
          ON r.organization_id = en.organization_id AND r.program_id = en.program_id
       WHERE r.status = 'active'
    ),
    summary AS (
      SELECT count(*) AS n,
             coalesce(bool_and(i.current_value >= i.required_value), false) AS all_met
        FROM items i
    )
    SELECT en.id, en.status,
           en.status <> 'withdrawn' AND s.n > 0 AND s.all_met,
           CASE WHEN en.status = 'withdrawn' THEN 'withdrawn'
                WHEN s.n = 0 THEN 'no_requirements'
                WHEN s.all_met THEN 'eligible'
                ELSE 'requirements_not_met' END,
           i.requirement_id, i.kind, i.current_value >= i.required_value,
           i.current_value, i.required_value, i.hour_category, i.course_id, i.module_id,
           i.assessment_id
      FROM en
     CROSS JOIN summary s
      LEFT JOIN items i ON true
     ORDER BY CASE i.kind::text WHEN 'min_hours' THEN 0 WHEN 'category_hours' THEN 1
                                WHEN 'minimum_programme_duration' THEN 2 WHEN 'course' THEN 3
                                WHEN 'module' THEN 4 ELSE 5 END,
              i.hour_category, i.requirement_id $$;

REVOKE ALL ON FUNCTION app.evaluate_eligibility(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.evaluate_eligibility(uuid, uuid) TO credentialtrack_app;

RESET ROLE;
