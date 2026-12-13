-- =====================================================================================
-- Stage 13: trainer-written assessments (user decisions, 2026-12-13).
--
--   * When every required course (and module) is complete, the learner asks for an assessment.
--     The cohort's active trainers are notified in the app; when the cohort has no trainer, the
--     organization's owners, admins and coordinators are.
--   * A trainer of that cohort (or a manager) writes the questions, gives each question its
--     marks, sets the passing marks and sends them. The learner is notified.
--   * The learner answers every question and sends the answers. The trainer who sent the
--     questions is notified (or, when they can no longer assess, the same people as above).
--   * The trainer gives each answer 0 up to its marks (partial marks allowed). Pass = total
--     marks >= passing marks. On a pass the certificate is issued AUTOMATICALLY when the learner
--     is eligible (every required course + this assessment). The learner is notified.
--   * After a fail the learner can ask again (a new request). At most one open request and at
--     most one passed request per enrollment (unique indexes in 0045).
--   * Eligibility: a pass_assessment requirement WITHOUT an assessment_id means "pass the
--     trainer's assessment". Every active program gets one, and every active course gets a
--     course requirement (backfill below; the app adds them for new programs and courses).
--   * The old criteria assessments are no longer used by the app; their tables, rows and
--     functions stay as history. Nothing is deleted.
--
-- Security: the app role may only READ the new tables (RLS below). Learners see only their own
-- requests; assessors only requests of cohorts they actively train; owners, admins and
-- coordinators all requests of their organization. A notification is visible only to its user.
-- Every change goes through the SECURITY DEFINER functions below (owned by credentialtrack_rls),
-- which check the caller, write the audit event and create the notifications.
-- =====================================================================================

-- ---------------------------------------------------------------------- privileges
REVOKE ALL ON public.assessment_requests, public.assessment_request_questions,
  public.notifications FROM PUBLIC, credentialtrack_app;
GRANT SELECT ON public.assessment_requests, public.assessment_request_questions,
  public.notifications TO credentialtrack_app;
GRANT SELECT, INSERT, UPDATE ON public.assessment_requests, public.assessment_request_questions,
  public.notifications TO credentialtrack_rls;
-- Only for the backfill of the automatic requirements (below); revoked again at the end.
GRANT INSERT ON public.credential_requirements TO credentialtrack_rls;
-- The requirements guard locks the course row (FOR SHARE needs an UPDATE privilege); also
-- only for the backfill and revoked at the end (the helper role had no UPDATE on courses).
GRANT UPDATE (status) ON public.courses TO credentialtrack_rls;
GRANT SELECT ON public.cohort_trainers TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.assessment_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_request_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_request_questions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications FORCE ROW LEVEL SECURITY;

-- Staff who may assess this enrollment (app.can_record_assessment: managers, or an assessor who
-- actively trains the cohort), or the learner themselves (current learner membership).
CREATE POLICY assessment_requests_select ON public.assessment_requests FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND (app.can_record_assessment(organization_id, enrollment_id)
              OR (learner_user_id = app.current_user_id()
                  AND app.learner_can_view_hours(organization_id, enrollment_id))));
-- Questions follow their request (the subquery applies the policy above).
CREATE POLICY assessment_request_questions_select ON public.assessment_request_questions
  FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND EXISTS (SELECT 1 FROM public.assessment_requests r
                      WHERE r.organization_id = assessment_request_questions.organization_id
                        AND r.id = assessment_request_questions.request_id));
CREATE POLICY notifications_select ON public.notifications FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id() AND user_id = app.current_user_id());

CREATE POLICY rls_helper_all ON public.assessment_requests AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.assessment_request_questions AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.notifications AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

-- ------------------------------------------------------------------------ triggers
CREATE TRIGGER assessment_requests_timestamps BEFORE INSERT OR UPDATE
  ON public.assessment_requests FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER assessment_request_questions_timestamps BEFORE INSERT OR UPDATE
  ON public.assessment_request_questions FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
-- Live cohort progress refreshes when a request changes (same function as the old attempts).
CREATE TRIGGER progress_bump_insert AFTER INSERT ON public.assessment_requests
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_assessment_attempts();
CREATE TRIGGER progress_bump_update AFTER UPDATE ON public.assessment_requests
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_assessment_attempts();

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------------- helpers
-- A person's display name: their name, else their email, else "A learner".
CREATE FUNCTION app.person_label(p_user_id uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT coalesce((SELECT coalesce(nullif(btrim(u.name), ''), u.email::text)
                           FROM public.users u WHERE u.id = p_user_id), 'A learner') $$;

-- Creates one notification, only for an ACTIVE member of the organization.
CREATE FUNCTION app.notify(p_org_id uuid, p_user_id uuid, p_kind public.notification_kind,
                           p_title text, p_request_id uuid)
  RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    INSERT INTO public.notifications (organization_id, user_id, kind, title,
                                      assessment_request_id)
    SELECT p_org_id, p_user_id, p_kind, left(p_title, 300), p_request_id
     WHERE EXISTS (SELECT 1 FROM public.memberships m
                    WHERE m.organization_id = p_org_id AND m.user_id = p_user_id
                      AND m.status = 'active') $$;

-- Who hears about a request of this enrollment: the cohort's ACTIVE trainers (active assessor
-- members); when there are none, the organization's active owners, admins and coordinators.
-- Never the learner.
CREATE FUNCTION app.assessment_request_staff(p_org_id uuid, p_enrollment_id uuid)
  RETURNS SETOF uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_learner uuid;
  v_found boolean := false;
  v_user uuid;
BEGIN
  SELECT e.user_id INTO v_learner FROM public.enrollments e
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id;
  FOR v_user IN
    SELECT DISTINCT t.user_id
      FROM public.enrollments e
      JOIN public.cohort_trainers t
        ON t.organization_id = e.organization_id AND t.cohort_id = e.cohort_id
      JOIN public.memberships m
        ON m.organization_id = t.organization_id AND m.user_id = t.user_id
     WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
       AND t.status = 'active' AND m.status = 'active' AND m.role = 'assessor'
       AND t.user_id IS DISTINCT FROM v_learner
  LOOP
    v_found := true;
    RETURN NEXT v_user;
  END LOOP;
  IF NOT v_found THEN
    RETURN QUERY
      SELECT m.user_id FROM public.memberships m
       WHERE m.organization_id = p_org_id AND m.status = 'active'
         AND m.role IN ('owner', 'admin', 'coordinator')
         AND m.user_id IS DISTINCT FROM v_learner;
  END IF;
END $$;

-- Has this enrollment completed every ACTIVE course and module requirement of its program?
-- (True when the program requires no course or module.)
CREATE FUNCTION app.assessment_courses_done(p_org_id uuid, p_enrollment_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT EXISTS (SELECT 1 FROM public.enrollments e
                    WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id)
       AND NOT EXISTS (
         SELECT 1
           FROM public.enrollments e
           JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
           JOIN public.credential_requirements r
             ON r.organization_id = k.organization_id AND r.program_id = k.program_id
          WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
            AND r.status = 'active' AND r.kind::text IN ('course', 'module')
            AND NOT EXISTS (SELECT 1 FROM public.completions x
                             WHERE x.organization_id = e.organization_id
                               AND x.enrollment_id = e.id
                               AND x.learner_user_id = e.user_id
                               AND x.status = 'active'
                               AND x.kind::text = r.kind::text
                               AND x.course_id = r.course_id
                               AND (r.kind::text = 'course' OR x.module_id = r.module_id))) $$;

-- For the app: may this enrollment ask for an assessment now? The learner themselves or staff
-- who may assess it; NULL for anyone else.
CREATE FUNCTION app.assessment_request_ready(p_org_id uuid, p_enrollment_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT CASE WHEN app.learner_can_view_hours(p_org_id, p_enrollment_id)
                  OR app.can_record_assessment(p_org_id, p_enrollment_id)
                THEN app.assessment_courses_done(p_org_id, p_enrollment_id) END $$;

-- The program's name, for notification titles.
CREATE FUNCTION app.program_label(p_org_id uuid, p_program_id uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT coalesce((SELECT p.name::text FROM public.programs p
                          WHERE p.organization_id = p_org_id AND p.id = p_program_id),
                        'your programme') $$;

-- ----------------------------------------------------------- automatic certificate
-- app.issue_certificate (0030) split in two: the core below does the work WITHOUT the role
-- check (it is not executable by the app role); app.issue_certificate keeps the manager check
-- and calls it; app.assessment_request_mark calls it directly after a pass. Same locks,
-- decision, snapshot, retries and audit as 0030, except the old attempts lock is replaced by
-- the passed assessment request lock (training hours are retired).
CREATE FUNCTION app.certificate_issue_core(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (certificate_id uuid, certificate_number text, certificate_title text,
                 issued_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_program_id uuid;
  v_program record;
  v_enrollment record;
  v_issued timestamptz := now();
  v_expires timestamptz;
  v_rows integer;
  v_reasons integer;
  v_reason text;
  v_eligible_all boolean;
  v_eligible_any boolean;
  v_status text;
  v_items integer;
  v_unmet integer;
  v_requirements jsonb;
  v_snapshot jsonb;
  v_number text;
  v_code text;
  v_id uuid;
  v_constraint text;
BEGIN
  IF p_org_id IS NULL OR p_enrollment_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Certificates must be issued in a read committed transaction'
      USING ERRCODE = '0A000';
  END IF;

  SELECT k.program_id INTO v_program_id
    FROM public.enrollments e
    JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT p.certificate_title, p.certificate_validity_months INTO v_program
    FROM public.programs p
   WHERE p.organization_id = p_org_id AND p.id = v_program_id
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Eligibility could not be confirmed' USING ERRCODE = '23514';
  END IF;
  SELECT e.user_id, e.status INTO v_enrollment
    FROM public.enrollments e
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  PERFORM 1 FROM public.credential_requirements r
   WHERE r.organization_id = p_org_id AND r.program_id = v_program_id AND r.status = 'active'
   ORDER BY r.id
     FOR SHARE;
  PERFORM 1 FROM public.assessment_requests q
   WHERE q.organization_id = p_org_id AND q.enrollment_id = p_enrollment_id
     AND q.status = 'passed'
     FOR SHARE;

  IF EXISTS (SELECT 1 FROM public.certificates c
              WHERE c.organization_id = p_org_id AND c.enrollment_id = p_enrollment_id
                AND c.status = 'valid') THEN
    RAISE EXCEPTION 'This enrollment already has a valid certificate'
      USING ERRCODE = '23505', CONSTRAINT = 'certificates_one_valid_key';
  END IF;

  SELECT count(*), count(DISTINCT x.reason), min(x.reason), bool_and(x.eligible),
         bool_or(x.eligible), min(x.enrollment_status::text),
         count(x.requirement_id), count(x.requirement_id) FILTER (WHERE x.met IS NOT TRUE),
         COALESCE(jsonb_agg(jsonb_build_object(
                    'requirementId', x.requirement_id, 'kind', x.kind, 'met', x.met,
                    'current', x.current_value, 'required', x.required_value,
                    'hourCategory', x.hour_category, 'courseId', x.course_id,
                    'moduleId', x.module_id, 'assessmentId', x.assessment_id)
                    ORDER BY x.ordinality) FILTER (WHERE x.requirement_id IS NOT NULL),
                  '[]'::jsonb)
    INTO v_rows, v_reasons, v_reason, v_eligible_all, v_eligible_any, v_status, v_items,
         v_unmet, v_requirements
    FROM app.evaluate_eligibility(p_org_id, p_enrollment_id) WITH ORDINALITY AS x;

  IF v_rows > 0 AND v_reasons = 1 AND v_reason = 'withdrawn' THEN
    RAISE EXCEPTION 'Withdrawn enrollments cannot receive a certificate' USING ERRCODE = '23514';
  END IF;
  IF v_rows > 0 AND v_reasons = 1 AND v_reason = 'no_requirements' THEN
    RAISE EXCEPTION 'This program has no requirements, so no certificate can be issued'
      USING ERRCODE = '23514';
  END IF;
  IF v_rows > 0 AND v_reasons = 1 AND v_reason = 'requirements_not_met' THEN
    RAISE EXCEPTION 'Not all requirements are met' USING ERRCODE = '23514';
  END IF;
  IF v_rows = 0 OR v_reasons <> 1 OR v_reason IS DISTINCT FROM 'eligible'
     OR v_eligible_all IS NOT TRUE OR v_eligible_any IS NOT TRUE
     OR v_items <> v_rows OR v_items = 0 OR v_unmet <> 0
     OR v_status IS DISTINCT FROM v_enrollment.status::text OR v_status = 'withdrawn' THEN
    RAISE EXCEPTION 'Eligibility could not be confirmed' USING ERRCODE = '23514';
  END IF;

  v_expires := app.certificate_expiry(v_issued, v_program.certificate_validity_months);
  v_snapshot := jsonb_build_object(
    'version', 1,
    'evaluatedAt', v_issued,
    'programId', v_program_id,
    'enrollmentStatus', v_status,
    'eligible', true,
    'reason', v_reason,
    'certificateTitle', v_program.certificate_title,
    'validityMonths', v_program.certificate_validity_months,
    'requirements', v_requirements);

  FOR v_try IN 1..5 LOOP
    v_number := app.new_certificate_number(v_issued);
    v_code := app.new_certificate_code();
    BEGIN
      INSERT INTO public.certificates (organization_id, enrollment_id, learner_user_id, program_id,
                                       certificate_number, verification_code, title, issued_at,
                                       expires_at, requirements_snapshot)
      VALUES (p_org_id, p_enrollment_id, v_enrollment.user_id, v_program_id, v_number, v_code,
              v_program.certificate_title, v_issued, v_expires, v_snapshot)
      RETURNING id INTO v_id;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint NOT IN ('certificates_number_key', 'certificates_verification_code_key')
         OR v_try = 5 THEN
        RAISE;
      END IF;
    END;
  END LOOP;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'certificate.issued', 'certificate', v_id::text,
          jsonb_build_object('certificateId', v_id, 'certificateNumber', v_number,
                             'enrollmentId', p_enrollment_id, 'programId', v_program_id,
                             'learnerUserId', v_enrollment.user_id,
                             'expiresAt', v_expires,
                             'requirementCount', v_items));

  RETURN QUERY SELECT v_id, v_number, v_program.certificate_title::text, v_issued, v_expires;
END $$;

-- Same contract as 0030 (managers only); the work is done by the core above.
CREATE OR REPLACE FUNCTION app.issue_certificate(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (certificate_id uuid, certificate_number text, certificate_title text,
                 issued_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  IF p_org_id IS NULL OR p_enrollment_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can issue certificates'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT * FROM app.certificate_issue_core(p_org_id, p_enrollment_id);
END $$;

-- ------------------------------------------------------------------------ eligibility
-- app.evaluate_eligibility (0029) with one change: a pass_assessment requirement WITHOUT an
-- assessment is met when the enrollment has a PASSED trainer assessment request. (Old
-- requirements of the retired kinds are archived and never evaluated.)
CREATE OR REPLACE FUNCTION app.evaluate_eligibility(p_org_id uuid, p_enrollment_id uuid)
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
                 CASE WHEN r.assessment_id IS NULL THEN
                        CASE WHEN EXISTS (SELECT 1 FROM public.assessment_requests q
                                           WHERE q.organization_id = en.organization_id
                                             AND q.enrollment_id = en.id
                                             AND q.learner_user_id = en.user_id
                                             AND q.status = 'passed')
                             THEN 1::bigint ELSE 0::bigint END
                      WHEN EXISTS (SELECT 1 FROM public.assessment_attempts t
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

-- The learner's own requirements (0028), same result type. For the trainer's assessment
-- (pass_assessment without an assessment) assessment_passed says whether it is passed.
CREATE OR REPLACE FUNCTION app.my_progress_requirements(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (
    id uuid,
    kind public.requirement_kind,
    min_minutes integer,
    course_id uuid,
    course_name text,
    module_id uuid,
    module_name text,
    assessment_id uuid,
    assessment_title text,
    min_days integer,
    assessment_passed boolean,
    hour_category public.hour_category
  )
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT r.id, r.kind, r.min_minutes,
           r.course_id, c.name::text, r.module_id, m.name::text,
           r.assessment_id, a.title::text, r.min_days,
           CASE WHEN r.kind::text = 'pass_assessment' AND r.assessment_id IS NULL THEN
                  EXISTS (SELECT 1 FROM public.assessment_requests q
                           WHERE q.organization_id = e.organization_id
                             AND q.enrollment_id = e.id
                             AND q.learner_user_id = e.user_id
                             AND q.status = 'passed')
                WHEN r.assessment_id IS NULL THEN NULL
                ELSE EXISTS (SELECT 1 FROM public.assessment_attempts t
                              WHERE t.organization_id = e.organization_id
                                AND t.enrollment_id = e.id
                                AND t.learner_user_id = e.user_id
                                AND t.assessment_id = r.assessment_id
                                AND t.status = 'recorded'
                                AND t.passed) END,
           r.hour_category
      FROM public.enrollments e
      JOIN public.cohorts co
        ON co.organization_id = e.organization_id AND co.id = e.cohort_id
      JOIN public.credential_requirements r
        ON r.organization_id = co.organization_id AND r.program_id = co.program_id
      LEFT JOIN public.courses c
        ON c.organization_id = r.organization_id AND c.id = r.course_id
      LEFT JOIN public.modules m
        ON m.organization_id = r.organization_id AND m.id = r.module_id
      LEFT JOIN public.assessments a
        ON a.organization_id = r.organization_id AND a.program_id = r.program_id
       AND a.id = r.assessment_id
     WHERE app.learner_can_view_hours(p_org_id, p_enrollment_id)
       AND e.organization_id = p_org_id
       AND e.id = p_enrollment_id
       AND r.status = 'active'
     ORDER BY CASE r.kind::text WHEN 'min_hours' THEN 0 WHEN 'category_hours' THEN 1
                                WHEN 'minimum_programme_duration' THEN 2 WHEN 'course' THEN 3
                                WHEN 'module' THEN 4 ELSE 5 END,
              r.hour_category, c.position, m.position, a.title, r.id $$;

-- Live cohort progress inputs (0028) plus the enrollments with a PASSED trainer assessment.
CREATE OR REPLACE FUNCTION app.cohort_progress_inputs(p_org_id uuid, p_cohort_id uuid) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT jsonb_build_object(
      'revision', coalesce((SELECT r.revision FROM public.cohort_progress_revisions r
                             WHERE r.organization_id = c.organization_id AND r.cohort_id = c.id), 0),
      'asOf', now(),
      'requirements', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', q.id, 'kind', q.kind, 'minMinutes', q.min_minutes,
                                            'courseId', q.course_id, 'moduleId', q.module_id,
                                            'assessmentId', q.assessment_id, 'minDays', q.min_days,
                                            'hourCategory', q.hour_category)
                         ORDER BY q.id)
          FROM public.credential_requirements q
         WHERE q.organization_id = c.organization_id AND q.program_id = c.program_id
           AND q.status = 'active'), '[]'::jsonb),
      'enrollments', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                 'id', e.id, 'status', e.status, 'enrolledAt', e.created_at,
                 'approvedMinutes', coalesce(h.approved, 0), 'pendingMinutes', coalesce(h.pending, 0),
                 'approvedByCategory', coalesce((
                   SELECT jsonb_object_agg(g.category, g.minutes)
                     FROM (SELECT x.category, sum(x.minutes) AS minutes
                             FROM public.hour_entries x
                            WHERE x.organization_id = e.organization_id AND x.enrollment_id = e.id
                              AND x.status = 'approved'
                            GROUP BY x.category) g), '{}'::jsonb))
               ORDER BY e.id)
          FROM public.enrollments e
          LEFT JOIN LATERAL (
            SELECT sum(x.minutes) FILTER (WHERE x.status = 'approved') AS approved,
                   sum(x.minutes) FILTER (WHERE x.status = 'submitted') AS pending
              FROM public.hour_entries x
             WHERE x.organization_id = e.organization_id AND x.enrollment_id = e.id) h ON true
         WHERE e.organization_id = c.organization_id AND e.cohort_id = c.id), '[]'::jsonb),
      'completions', coalesce((
        SELECT jsonb_agg(jsonb_build_object('enrollmentId', x.enrollment_id, 'kind', x.kind,
                                            'courseId', x.course_id, 'moduleId', x.module_id,
                                            'status', x.status)
                         ORDER BY x.enrollment_id, x.id)
          FROM public.completions x
          JOIN public.enrollments e ON e.organization_id = x.organization_id AND e.id = x.enrollment_id
         WHERE e.organization_id = c.organization_id AND e.cohort_id = c.id), '[]'::jsonb),
      'passedAssessments', coalesce((
        SELECT jsonb_agg(jsonb_build_object('enrollmentId', p.enrollment_id,
                                            'assessmentId', p.assessment_id)
                         ORDER BY p.enrollment_id, p.assessment_id)
          FROM (SELECT DISTINCT t.enrollment_id, t.assessment_id
                  FROM public.assessment_attempts t
                  JOIN public.enrollments e
                    ON e.organization_id = t.organization_id AND e.id = t.enrollment_id
                 WHERE e.organization_id = c.organization_id AND e.cohort_id = c.id
                   AND t.status = 'recorded' AND t.passed) p), '[]'::jsonb),
      'passedTrainerAssessments', coalesce((
        SELECT jsonb_agg(q.enrollment_id ORDER BY q.enrollment_id)
          FROM public.assessment_requests q
          JOIN public.enrollments e
            ON e.organization_id = q.organization_id AND e.id = q.enrollment_id
         WHERE e.organization_id = c.organization_id AND e.cohort_id = c.id
           AND q.status = 'passed'), '[]'::jsonb))
      FROM public.cohorts c
     WHERE c.organization_id = p_org_id AND c.id = p_cohort_id
       AND app.can_publish_cohort_progress(p_org_id, p_cohort_id) $$;

-- Staff progress pages: which of these enrollments have a PASSED trainer assessment. Any staff
-- role of the current organization (the same people who may read eligibility); only ids.
CREATE FUNCTION app.passed_trainer_assessments(p_org_id uuid, p_enrollment_ids uuid[])
  RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT DISTINCT q.enrollment_id
      FROM public.assessment_requests q
     WHERE p_org_id = app.current_org_id()
       AND app.has_org_role(p_org_id,
             ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
       AND q.organization_id = p_org_id
       AND q.enrollment_id = ANY (p_enrollment_ids)
       AND q.status = 'passed' $$;

-- --------------------------------------------------------------------- the workflow
-- 1. The learner asks for an assessment. Returns the new request id. Raises:
--   42501  not the learner of this enrollment (or not a current learner member)
--   23514  withdrawn / courses not finished / already passed
--   23505  assessment_requests_open_key: a request is already open
CREATE FUNCTION app.assessment_request_create(p_org_id uuid, p_enrollment_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_enr record;
  v_id uuid;
  v_title text;
  v_staff uuid;
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id() OR v_user IS NULL
     OR NOT app.learner_can_view_hours(p_org_id, p_enrollment_id) THEN
    RAISE EXCEPTION 'Only the learner can ask for their assessment' USING ERRCODE = '42501';
  END IF;
  -- Lock the enrollment: two requests at the same moment wait for each other.
  SELECT e.id, e.user_id, e.status, k.program_id INTO v_enr
    FROM public.enrollments e
    JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
     FOR NO KEY UPDATE OF e;
  IF NOT FOUND OR v_enr.user_id IS DISTINCT FROM v_user THEN
    RAISE EXCEPTION 'Only the learner can ask for their assessment' USING ERRCODE = '42501';
  END IF;
  IF v_enr.status = 'withdrawn' THEN
    RAISE EXCEPTION 'Withdrawn enrollments cannot ask for an assessment' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.assessment_requests q
              WHERE q.organization_id = p_org_id AND q.enrollment_id = p_enrollment_id
                AND q.status = 'passed') THEN
    RAISE EXCEPTION 'You have already passed this assessment' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.assessment_requests q
              WHERE q.organization_id = p_org_id AND q.enrollment_id = p_enrollment_id
                AND q.status IN ('requested', 'questions_sent', 'submitted')) THEN
    RAISE EXCEPTION 'You have already asked for an assessment'
      USING ERRCODE = '23505', CONSTRAINT = 'assessment_requests_open_key';
  END IF;
  IF NOT app.assessment_courses_done(p_org_id, p_enrollment_id) THEN
    RAISE EXCEPTION 'Finish all your courses before asking for an assessment'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.assessment_requests (organization_id, enrollment_id, learner_user_id,
                                          program_id)
  VALUES (p_org_id, p_enrollment_id, v_user, v_enr.program_id)
  RETURNING id INTO v_id;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'assessment.requested', 'assessment_request', v_id::text,
          jsonb_build_object('enrollmentId', p_enrollment_id, 'programId', v_enr.program_id,
                             'learnerUserId', v_user));

  v_title := app.person_label(v_user) || ' finished the courses of '
             || app.program_label(p_org_id, v_enr.program_id) || ' and asked for an assessment';
  FOR v_staff IN SELECT * FROM app.assessment_request_staff(p_org_id, p_enrollment_id) LOOP
    PERFORM app.notify(p_org_id, v_staff, 'assessment_requested', v_title, v_id);
  END LOOP;
  RETURN v_id;
END $$;

-- Locks one request of the current organization for a staff action and checks the caller.
CREATE FUNCTION app.lock_request_for_staff(p_org_id uuid, p_request_id uuid)
  RETURNS public.assessment_requests
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_req public.assessment_requests;
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'Assessment request not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_req FROM public.assessment_requests q
   WHERE q.organization_id = p_org_id AND q.id = p_request_id
     FOR NO KEY UPDATE;
  IF NOT FOUND OR NOT app.can_record_assessment(p_org_id, v_req.enrollment_id) THEN
    RAISE EXCEPTION 'Assessment request not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_req.learner_user_id = app.current_user_id() THEN
    RAISE EXCEPTION 'You cannot assess yourself' USING ERRCODE = '42501';
  END IF;
  RETURN v_req;
END $$;

-- 2. The trainer sends the questions. p_questions: [{"question": text, "marks": 1-1000}, ...]
-- (1-50 items, in order). p_pass_marks: 1 - the total. Raises P0002 (not found / not allowed),
-- 42501 (self), 23514 (wrong state or invalid input), 22023 (malformed input).
CREATE FUNCTION app.assessment_request_send_questions(p_org_id uuid, p_request_id uuid,
                                                      p_questions jsonb, p_pass_marks integer)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_req public.assessment_requests;
  v_item jsonb;
  v_pos integer := 0;
  v_text text;
  v_marks integer;
  v_total integer := 0;
BEGIN
  v_req := app.lock_request_for_staff(p_org_id, p_request_id);
  IF v_req.status <> 'requested' THEN
    RAISE EXCEPTION 'The questions for this request were already sent' USING ERRCODE = '23514';
  END IF;
  IF p_questions IS NULL OR jsonb_typeof(p_questions) <> 'array'
     OR jsonb_array_length(p_questions) NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'Add between 1 and 50 questions' USING ERRCODE = '23514';
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_questions) LOOP
    v_pos := v_pos + 1;
    IF jsonb_typeof(v_item) <> 'object' OR jsonb_typeof(v_item -> 'question') <> 'string'
       OR jsonb_typeof(v_item -> 'marks') <> 'number' THEN
      RAISE EXCEPTION 'Question % is not valid', v_pos USING ERRCODE = '22023';
    END IF;
    v_text := btrim(v_item ->> 'question');
    IF char_length(v_text) NOT BETWEEN 1 AND 2000 THEN
      RAISE EXCEPTION 'Question % must be 1 to 2000 characters', v_pos USING ERRCODE = '23514';
    END IF;
    IF (v_item ->> 'marks') !~ '^[0-9]{1,4}$' THEN
      RAISE EXCEPTION 'Marks for question % must be a whole number', v_pos
        USING ERRCODE = '23514';
    END IF;
    v_marks := (v_item ->> 'marks')::integer;
    IF v_marks NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION 'Marks for question % must be 1 to 1000', v_pos USING ERRCODE = '23514';
    END IF;
    v_total := v_total + v_marks;
    INSERT INTO public.assessment_request_questions (organization_id, request_id, position,
                                                     question, marks)
    VALUES (p_org_id, p_request_id, v_pos, v_text, v_marks);
  END LOOP;
  IF p_pass_marks IS NULL OR p_pass_marks NOT BETWEEN 1 AND v_total THEN
    RAISE EXCEPTION 'Passing marks must be between 1 and %', v_total USING ERRCODE = '23514';
  END IF;

  UPDATE public.assessment_requests
     SET status = 'questions_sent', total_marks = v_total, pass_marks = p_pass_marks,
         questions_sent_at = now(), questions_sent_by_user_id = app.current_user_id()
   WHERE organization_id = p_org_id AND id = p_request_id;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'assessment.questions_sent',
          'assessment_request', p_request_id::text,
          jsonb_build_object('enrollmentId', v_req.enrollment_id, 'questionCount', v_pos,
                             'totalMarks', v_total, 'passMarks', p_pass_marks));
  PERFORM app.notify(p_org_id, v_req.learner_user_id, 'assessment_questions_sent',
                     'Your assessment for ' || app.program_label(p_org_id, v_req.program_id)
                       || ' is ready. Answer the questions and send them to your trainer',
                     p_request_id);
END $$;

-- 3. The learner sends the answers. p_answers: [{"id": question id, "answer": text}, ...]
-- with EVERY question exactly once; each answer 1-5000 characters after trimming.
CREATE FUNCTION app.assessment_request_submit_answers(p_org_id uuid, p_request_id uuid,
                                                      p_answers jsonb)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_req public.assessment_requests;
  v_count integer;
  v_given integer;
  v_title text;
  v_staff uuid;
  v_notified boolean := false;
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id() OR v_user IS NULL THEN
    RAISE EXCEPTION 'Assessment request not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_req FROM public.assessment_requests q
   WHERE q.organization_id = p_org_id AND q.id = p_request_id
     FOR NO KEY UPDATE;
  IF NOT FOUND OR v_req.learner_user_id IS DISTINCT FROM v_user
     OR NOT app.learner_can_view_hours(p_org_id, v_req.enrollment_id) THEN
    RAISE EXCEPTION 'Assessment request not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_req.status <> 'questions_sent' THEN
    RAISE EXCEPTION 'These answers cannot be sent now' USING ERRCODE = '23514';
  END IF;
  IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' THEN
    RAISE EXCEPTION 'Answer every question' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_answers) a
              WHERE jsonb_typeof(a.value) <> 'object'
                 OR jsonb_typeof(a.value -> 'id') <> 'string'
                 OR jsonb_typeof(a.value -> 'answer') <> 'string'
                 OR (a.value ->> 'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
    RAISE EXCEPTION 'Answer every question' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_answers) a
              WHERE char_length(btrim(a.value ->> 'answer')) NOT BETWEEN 1 AND 5000) THEN
    RAISE EXCEPTION 'Every answer must be 1 to 5000 characters' USING ERRCODE = '23514';
  END IF;
  SELECT count(*) INTO v_count FROM public.assessment_request_questions x
   WHERE x.organization_id = p_org_id AND x.request_id = p_request_id;
  SELECT count(DISTINCT x.id) INTO v_given
    FROM jsonb_array_elements(p_answers) a
    JOIN public.assessment_request_questions x
      ON x.organization_id = p_org_id AND x.request_id = p_request_id
     AND x.id = (a.value ->> 'id')::uuid;
  IF v_given <> v_count OR jsonb_array_length(p_answers) <> v_count THEN
    RAISE EXCEPTION 'Answer every question' USING ERRCODE = '23514';
  END IF;

  UPDATE public.assessment_request_questions x
     SET answer = btrim(a.value ->> 'answer')
    FROM jsonb_array_elements(p_answers) a
   WHERE x.organization_id = p_org_id AND x.request_id = p_request_id
     AND x.id = (a.value ->> 'id')::uuid;
  UPDATE public.assessment_requests
     SET status = 'submitted', submitted_at = now()
   WHERE organization_id = p_org_id AND id = p_request_id;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'assessment.answers_submitted', 'assessment_request',
          p_request_id::text,
          jsonb_build_object('enrollmentId', v_req.enrollment_id, 'questionCount', v_count));

  v_title := app.person_label(v_user) || ' sent the answers for the '
             || app.program_label(p_org_id, v_req.program_id) || ' assessment. Ready to mark';
  -- The trainer who sent the questions, while they may still assess this learner.
  IF v_req.questions_sent_by_user_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.memberships m
                  WHERE m.organization_id = p_org_id
                    AND m.user_id = v_req.questions_sent_by_user_id
                    AND m.status = 'active'
                    AND (m.role IN ('owner', 'admin', 'coordinator')
                         OR (m.role = 'assessor'
                             AND app.is_active_cohort_trainer(p_org_id, v_req.enrollment_id,
                                                              m.user_id)))) THEN
    PERFORM app.notify(p_org_id, v_req.questions_sent_by_user_id, 'assessment_submitted',
                       v_title, p_request_id);
    v_notified := true;
  END IF;
  IF NOT v_notified THEN
    FOR v_staff IN SELECT * FROM app.assessment_request_staff(p_org_id, v_req.enrollment_id) LOOP
      PERFORM app.notify(p_org_id, v_staff, 'assessment_submitted', v_title, p_request_id);
    END LOOP;
  END IF;
END $$;

-- 4. The trainer marks the answers. p_marks: [{"id": question id, "marks": 0..question marks}]
-- with EVERY question exactly once. p_feedback: optional comment for the learner (<= 2000).
-- Pass = total >= pass marks. On a pass the certificate is issued automatically when the
-- learner is eligible and has no valid certificate yet (otherwise a manager can issue it later).
CREATE FUNCTION app.assessment_request_mark(p_org_id uuid, p_request_id uuid, p_marks jsonb,
                                            p_feedback text)
  RETURNS TABLE (passed boolean, awarded_marks integer, certificate_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_req public.assessment_requests;
  v_count integer;
  v_given integer;
  v_total integer;
  v_passed boolean;
  v_feedback text := nullif(btrim(coalesce(p_feedback, '')), '');
  v_cert uuid;
  v_program text;
BEGIN
  v_req := app.lock_request_for_staff(p_org_id, p_request_id);
  IF v_req.status <> 'submitted' THEN
    RAISE EXCEPTION 'This assessment cannot be marked now' USING ERRCODE = '23514';
  END IF;
  IF v_feedback IS NOT NULL AND char_length(v_feedback) > 2000 THEN
    RAISE EXCEPTION 'Feedback must be at most 2000 characters' USING ERRCODE = '23514';
  END IF;
  IF p_marks IS NULL OR jsonb_typeof(p_marks) <> 'array'
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_marks) a
                 WHERE jsonb_typeof(a.value) <> 'object'
                    OR jsonb_typeof(a.value -> 'id') <> 'string'
                    OR jsonb_typeof(a.value -> 'marks') <> 'number'
                    OR (a.value ->> 'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    OR (a.value ->> 'marks') !~ '^[0-9]{1,4}$') THEN
    RAISE EXCEPTION 'Give whole marks for every answer' USING ERRCODE = '23514';
  END IF;
  SELECT count(*) INTO v_count FROM public.assessment_request_questions x
   WHERE x.organization_id = p_org_id AND x.request_id = p_request_id;
  SELECT count(DISTINCT x.id) INTO v_given
    FROM jsonb_array_elements(p_marks) a
    JOIN public.assessment_request_questions x
      ON x.organization_id = p_org_id AND x.request_id = p_request_id
     AND x.id = (a.value ->> 'id')::uuid;
  IF v_given <> v_count OR jsonb_array_length(p_marks) <> v_count THEN
    RAISE EXCEPTION 'Give marks for every answer' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_marks) a
               JOIN public.assessment_request_questions x
                 ON x.organization_id = p_org_id AND x.request_id = p_request_id
                AND x.id = (a.value ->> 'id')::uuid
              WHERE (a.value ->> 'marks')::numeric > x.marks) THEN
    RAISE EXCEPTION 'Marks for an answer cannot be more than the question is worth'
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.assessment_request_questions x
     SET awarded_marks = (a.value ->> 'marks')::integer
    FROM jsonb_array_elements(p_marks) a
   WHERE x.organization_id = p_org_id AND x.request_id = p_request_id
     AND x.id = (a.value ->> 'id')::uuid;
  SELECT sum(x.awarded_marks)::integer INTO v_total FROM public.assessment_request_questions x
   WHERE x.organization_id = p_org_id AND x.request_id = p_request_id;
  v_passed := v_total >= v_req.pass_marks;

  UPDATE public.assessment_requests q
     SET status = CASE WHEN v_passed THEN 'passed' ELSE 'failed' END::public.assessment_request_status,
         awarded_marks = v_total, feedback = v_feedback, marked_at = now(),
         marked_by_user_id = app.current_user_id()
   WHERE q.organization_id = p_org_id AND q.id = p_request_id;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'assessment.marked', 'assessment_request',
          p_request_id::text,
          jsonb_build_object('enrollmentId', v_req.enrollment_id, 'passed', v_passed,
                             'awardedMarks', v_total, 'totalMarks', v_req.total_marks,
                             'passMarks', v_req.pass_marks));

  IF v_passed THEN
    BEGIN
      SELECT c.certificate_id INTO v_cert
        FROM app.certificate_issue_core(p_org_id, v_req.enrollment_id) c;
    EXCEPTION WHEN check_violation OR unique_violation THEN
      v_cert := NULL; -- not eligible yet, or already has a valid certificate
    END;
  END IF;

  v_program := app.program_label(p_org_id, v_req.program_id);
  PERFORM app.notify(p_org_id, v_req.learner_user_id, 'assessment_marked',
                     CASE WHEN v_passed AND v_cert IS NOT NULL THEN
                            'You passed the ' || v_program || ' assessment ('
                            || v_total || ' of ' || v_req.total_marks
                            || ' marks). Your certificate is ready to download'
                          WHEN v_passed THEN
                            'You passed the ' || v_program || ' assessment ('
                            || v_total || ' of ' || v_req.total_marks || ' marks)'
                          ELSE
                            'Your ' || v_program || ' assessment was marked: '
                            || v_total || ' of ' || v_req.total_marks
                            || ' marks, not passed yet. You can ask for a new assessment'
                     END,
                     p_request_id);
  RETURN QUERY SELECT v_passed, v_total, v_cert;
END $$;

-- Marks the CALLER's notifications of the current organization as read: the given ids, or all
-- of them when p_ids is NULL. Returns how many changed.
CREATE FUNCTION app.notifications_mark_read(p_org_id uuid, p_ids uuid[])
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN 0;
  END IF;
  UPDATE public.notifications n
     SET read_at = now()
   WHERE n.organization_id = p_org_id AND n.user_id = app.current_user_id()
     AND n.read_at IS NULL AND (p_ids IS NULL OR n.id = ANY (p_ids));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION app.person_label(uuid),
  app.notify(uuid, uuid, public.notification_kind, text, uuid),
  app.assessment_request_staff(uuid, uuid), app.assessment_courses_done(uuid, uuid),
  app.assessment_request_ready(uuid, uuid), app.program_label(uuid, uuid),
  app.certificate_issue_core(uuid, uuid), app.assessment_request_create(uuid, uuid),
  app.lock_request_for_staff(uuid, uuid),
  app.assessment_request_send_questions(uuid, uuid, jsonb, integer),
  app.assessment_request_submit_answers(uuid, uuid, jsonb),
  app.assessment_request_mark(uuid, uuid, jsonb, text),
  app.notifications_mark_read(uuid, uuid[]), app.passed_trainer_assessments(uuid, uuid[])
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.assessment_request_ready(uuid, uuid),
  app.assessment_request_create(uuid, uuid),
  app.assessment_request_send_questions(uuid, uuid, jsonb, integer),
  app.assessment_request_submit_answers(uuid, uuid, jsonb),
  app.assessment_request_mark(uuid, uuid, jsonb, text),
  app.notifications_mark_read(uuid, uuid[]), app.passed_trainer_assessments(uuid, uuid[])
  TO credentialtrack_app;

-- --------------------------------------------- backfill: courses + trainer assessment
-- Every ACTIVE program requires the trainer's assessment, and each of its ACTIVE courses (that
-- is not already required). Audit: requirement.created with reason 'trainer-assessments'.
WITH added AS (
  INSERT INTO public.credential_requirements (organization_id, program_id, kind)
  SELECT p.organization_id, p.id, 'pass_assessment'::public.requirement_kind
    FROM public.programs p
   WHERE p.status = 'active'
     AND NOT EXISTS (SELECT 1 FROM public.credential_requirements r
                      WHERE r.organization_id = p.organization_id AND r.program_id = p.id
                        AND r.kind::text = 'pass_assessment' AND r.assessment_id IS NULL
                        AND r.status = 'active')
  RETURNING id, organization_id, program_id
)
INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                 details)
SELECT a.organization_id, NULL, 'requirement.created', 'credential_requirement', a.id,
       jsonb_build_object('programId', a.program_id, 'kind', 'pass_assessment',
                          'reason', 'trainer-assessments')
  FROM added a;

WITH added AS (
  INSERT INTO public.credential_requirements (organization_id, program_id, kind, course_id)
  SELECT c.organization_id, c.program_id, 'course'::public.requirement_kind, c.id
    FROM public.courses c
    JOIN public.programs p ON p.organization_id = c.organization_id AND p.id = c.program_id
   WHERE c.status = 'active' AND p.status = 'active'
     AND NOT EXISTS (SELECT 1 FROM public.credential_requirements r
                      WHERE r.organization_id = c.organization_id AND r.program_id = c.program_id
                        AND r.kind::text = 'course' AND r.course_id = c.id
                        AND r.status = 'active')
  RETURNING id, organization_id, program_id, course_id
)
INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                 details)
SELECT a.organization_id, NULL, 'requirement.created', 'credential_requirement', a.id,
       jsonb_build_object('programId', a.program_id, 'kind', 'course', 'courseId', a.course_id,
                          'reason', 'trainer-assessments')
  FROM added a;

RESET ROLE;

-- The grants were only for the backfill above: the helper role keeps its earlier rights.
REVOKE INSERT ON public.credential_requirements FROM credentialtrack_rls;
REVOKE UPDATE (status) ON public.courses FROM credentialtrack_rls;
