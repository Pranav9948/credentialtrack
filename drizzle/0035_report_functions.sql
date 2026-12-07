-- =====================================================================================
-- Stage 12.2: report data in the database. Read-only trusted functions for the five staff
-- reports and the learner's own report (design: docs/stage-12-design.md sections 4-8 and 21).
-- Nothing here changes data, tables, policies or existing functions; no new tables, no new
-- privileges on any table.
--
--   who        staff reports: owner, admin, coordinator (permission reports:view). Assessors and
--              learners get 42501. app.my_report: the session user's OWN enrollments only
--              (learner path, app.learner_can_view_hours - permission records:view-own).
--   tenant     every function serves the session's organization only: a different or missing
--              organization/user returns NO rows (no existence leak). A program/cohort id of
--              another organization (or an unknown one) behaves exactly like an id with no data.
--   one truth  eligibility ONLY from app.evaluate_eligibility (called once per enrollment);
--              certificate state ONLY from app.certificate_state / certificate_expiry_window /
--              certificate_days_remaining; approved hours = status 'approved' only (revoked,
--              rejected, withdrawn and submitted never count as approved); completion =
--              enrollment status 'completed'.
--   filters    validated here (unknown values -> 22023), applied in SQL; text searches are
--              literal substrings (LIKE wildcards escaped, as in 0034).
--   dates      UTC calendar days: "from" = day 00:00 UTC inclusive, "to" = before the next day
--              00:00 UTC. Date columns are UTC dates of the stored instants.
--   paging     LIMIT/OFFSET (1..100 rows, offset <= 100,000), stable order with an id as the
--              final tie-breaker; total_count = all matching rows (window count).
--   planning   the PL/pgSQL report functions set plan_cache_mode = force_custom_plan: their
--              queries depend heavily on which filters are set, and the cached generic plan
--              PL/pgSQL switches to after five calls on one connection measured about 3x slower
--              (5,000 enrollments). Each call is planned for its own filter values instead.
--   private    never verification codes, storage keys, revocation reasons, review notes,
--              withdrawal notes, descriptions, attempt notes or requirement snapshots. Ids are
--              returned only for dashboard links (enrollment, program, cohort, certificate,
--              hour entry) - never a user id; exports must not include them.
-- =====================================================================================

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------------- helper
-- The report facts of a SET of enrollments of the organization (one row per enrollment found):
-- the eligibility verdict and counts from app.evaluate_eligibility (called once per enrollment),
-- approved/pending minutes, and each enrollment's LATEST certificate. One call for a whole page
-- (or a whole filtered scope): hours and certificates are read set-based, not row by row.
-- NO role check of its own, so the application role may NOT execute it: only the report
-- functions below (which check the caller first) use it. evaluate_eligibility still applies
-- its own checks, so for an unauthorized session no enrollment gets a row.
CREATE FUNCTION app.report_enrollment_facts(p_org_id uuid, p_enrollment_ids uuid[])
  RETURNS TABLE (enrollment_id uuid, eligible boolean, eligibility_status text,
                 requirements_total integer, requirements_met integer,
                 assessments_required integer, assessments_passed integer,
                 required_minutes integer, approved_minutes integer, pending_minutes integer,
                 certificate_number text, certificate_status text,
                 certificate_expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    WITH en AS MATERIALIZED (
      SELECT DISTINCT e.id, e.user_id
        FROM unnest(p_enrollment_ids) AS i(id)
        JOIN public.enrollments e ON e.id = i.id
       WHERE e.organization_id = p_org_id
    ),
    ev AS (
      SELECT en.id,
             x.eligible, x.reason, x.req_total, x.req_met, x.assess_req, x.assess_met, x.req_minutes
        FROM en
       CROSS JOIN LATERAL (
         SELECT bool_and(v.eligible) AS eligible, min(v.reason) AS reason,
                count(v.requirement_id)::integer AS req_total,
                count(*) FILTER (WHERE v.met)::integer AS req_met,
                count(*) FILTER (WHERE v.kind = 'pass_assessment')::integer AS assess_req,
                count(*) FILTER (WHERE v.kind = 'pass_assessment' AND v.met)::integer AS assess_met,
                max(v.required_value) FILTER (WHERE v.kind = 'min_hours')::integer AS req_minutes
           FROM app.evaluate_eligibility(p_org_id, en.id) v
         HAVING count(*) > 0) x
    ),
    h AS (
      SELECT x.enrollment_id AS id,
             coalesce(sum(x.minutes) FILTER (WHERE x.status = 'approved'), 0)::integer AS approved,
             coalesce(sum(x.minutes) FILTER (WHERE x.status = 'submitted'), 0)::integer AS pending
        FROM en
        JOIN public.hour_entries x
          ON x.organization_id = p_org_id AND x.enrollment_id = en.id
         AND x.learner_user_id = en.user_id
       GROUP BY x.enrollment_id
    ),
    c AS (
      SELECT DISTINCT ON (y.enrollment_id) y.enrollment_id AS id,
             y.certificate_number::text AS num, y.status, y.expires_at
        FROM en
        JOIN public.certificates y ON y.organization_id = p_org_id AND y.enrollment_id = en.id
       ORDER BY y.enrollment_id, y.issued_at DESC, y.id DESC
    )
    SELECT ev.id, ev.eligible, ev.reason, ev.req_total, ev.req_met, ev.assess_req, ev.assess_met,
           ev.req_minutes, coalesce(h.approved, 0), coalesce(h.pending, 0), c.num,
           CASE WHEN c.num IS NULL THEN 'none' ELSE app.certificate_state(c.status, c.expires_at) END,
           c.expires_at
      FROM ev
      LEFT JOIN h ON h.id = ev.id
      LEFT JOIN c ON c.id = ev.id $$;

-- ---------------------------------------------------------- A. organization completion
-- One 'summary' row for the scope (whole organization, one program and/or one cohort), then one
-- 'program' row per program in scope (programs without enrollments show zeros), by program name.
-- completion_percent = floor(100 * completed / (enrollments - withdrawn)); NULL when that
-- denominator is 0. Certificates are those of the enrollments in scope.
CREATE FUNCTION app.report_completion(p_org_id uuid, p_program_id uuid, p_cohort_id uuid)
  RETURNS TABLE (row_kind text, organization_name text, program_id uuid, program_name text,
                 program_status text, total_learners integer, total_enrollments integer,
                 active_enrollments integer, completed_enrollments integer,
                 withdrawn_enrollments integer, eligible_enrollments integer,
                 eligible_learners integer, certificate_holders integer,
                 certificates_valid integer, certificates_expired integer,
                 certificates_revoked integer, completion_percent integer,
                 generated_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  SET plan_cache_mode = force_custom_plan
  AS $$
#variable_conflict use_column
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view reports' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    WITH progs AS (
      SELECT p.id AS pid, p.name::text AS pname, p.status::text AS pstatus
        FROM public.programs p
       WHERE p.organization_id = p_org_id
         AND (p_program_id IS NULL OR p.id = p_program_id)
         AND (p_cohort_id IS NULL
              OR EXISTS (SELECT 1 FROM public.cohorts k
                          WHERE k.organization_id = p_org_id AND k.id = p_cohort_id
                            AND k.program_id = p.id))
    ),
    en AS (
      SELECT e.id AS eid, e.user_id AS uid, e.status AS st, k.program_id AS pid,
             x.eligible AS elig
        FROM public.enrollments e
        JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
        JOIN progs ON progs.pid = k.program_id
       CROSS JOIN LATERAL (SELECT bool_and(v.eligible) AS eligible
                             FROM app.evaluate_eligibility(p_org_id, e.id) v) x
       WHERE e.organization_id = p_org_id
         AND (p_cohort_id IS NULL OR e.cohort_id = p_cohort_id)
    ),
    certs AS (
      SELECT en.pid, c.learner_user_id AS uid, app.certificate_state(c.status, c.expires_at) AS state
        FROM en
        JOIN public.certificates c ON c.organization_id = p_org_id AND c.enrollment_id = en.eid
    ),
    es AS (
      SELECT en.pid, GROUPING(en.pid) AS g,
             count(DISTINCT en.uid)::integer AS learners, count(*)::integer AS enrollments,
             count(*) FILTER (WHERE en.st = 'active')::integer AS active,
             count(*) FILTER (WHERE en.st = 'completed')::integer AS completed,
             count(*) FILTER (WHERE en.st = 'withdrawn')::integer AS withdrawn,
             count(*) FILTER (WHERE en.elig)::integer AS elig_e,
             count(DISTINCT en.uid) FILTER (WHERE en.elig)::integer AS elig_l
        FROM en GROUP BY GROUPING SETS ((en.pid), ())
    ),
    cs AS (
      SELECT certs.pid, GROUPING(certs.pid) AS g,
             count(DISTINCT certs.uid) FILTER (WHERE certs.state = 'valid')::integer AS holders,
             count(*) FILTER (WHERE certs.state = 'valid')::integer AS valid,
             count(*) FILTER (WHERE certs.state = 'expired')::integer AS expired,
             count(*) FILTER (WHERE certs.state = 'revoked')::integer AS revoked
        FROM certs GROUP BY GROUPING SETS ((certs.pid), ())
    ),
    outrows AS (
      SELECT 0 AS ord, 'summary'::text AS kind, NULL::uuid AS pid, NULL::text AS pname,
             NULL::text AS pstatus, es.learners, es.enrollments, es.active, es.completed,
             es.withdrawn, es.elig_e, es.elig_l, cs.holders, cs.valid, cs.expired, cs.revoked
        FROM (SELECT 1) one
        LEFT JOIN es ON es.g = 1
        LEFT JOIN cs ON cs.g = 1
      UNION ALL
      SELECT 1, 'program', progs.pid, progs.pname, progs.pstatus, es.learners, es.enrollments,
             es.active, es.completed, es.withdrawn, es.elig_e, es.elig_l, cs.holders, cs.valid,
             cs.expired, cs.revoked
        FROM progs
        LEFT JOIN es ON es.g = 0 AND es.pid = progs.pid
        LEFT JOIN cs ON cs.g = 0 AND cs.pid = progs.pid
    )
    SELECT r.kind, o.name::text, r.pid, r.pname, r.pstatus,
           coalesce(r.learners, 0), coalesce(r.enrollments, 0), coalesce(r.active, 0),
           coalesce(r.completed, 0), coalesce(r.withdrawn, 0), coalesce(r.elig_e, 0),
           coalesce(r.elig_l, 0), coalesce(r.holders, 0), coalesce(r.valid, 0),
           coalesce(r.expired, 0), coalesce(r.revoked, 0),
           CASE WHEN coalesce(r.enrollments, 0) - coalesce(r.withdrawn, 0) > 0
                THEN (100 * coalesce(r.completed, 0))
                     / (coalesce(r.enrollments, 0) - coalesce(r.withdrawn, 0)) END,
           now()
      FROM outrows r
      JOIN public.organizations o ON o.id = p_org_id
     ORDER BY r.ord, lower(r.pname), r.pid;
END $$;

-- ------------------------------------------------------------------------ B. cohorts
-- One page of cohorts. p_cohort_status: all | planned | active | completed | cancelled.
-- p_sort: start_desc | name_asc | program_asc. The page is chosen first (from cohort columns
-- only); the statistics are computed for the cohorts of that page only.
--   avg_requirements_met  mean met requirements of NON-withdrawn enrollments (NULL if none)
--   approved_minutes_total approved entries of every enrollment of the cohort
--   assessment_passes     required assessments passed, summed over NON-withdrawn enrollments
--   eligible_learners     distinct learners with an eligible enrollment in the cohort
CREATE FUNCTION app.report_cohorts(p_org_id uuid, p_program_id uuid, p_cohort_id uuid,
                                   p_cohort_status text, p_sort text, p_limit integer,
                                   p_offset integer)
  RETURNS TABLE (cohort_id uuid, cohort_name text, cohort_status text, start_date date,
                 end_date date, program_id uuid, program_name text, total_learners integer,
                 active_learners integer, completed_learners integer,
                 withdrawn_learners integer, requirements_total integer,
                 avg_requirements_met numeric, approved_minutes_total bigint,
                 assessments_required integer, assessment_passes integer,
                 eligible_learners integer, certificates_valid integer,
                 certificates_expired integer, certificates_revoked integer,
                 total_count integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  SET plan_cache_mode = force_custom_plan
  AS $$
#variable_conflict use_column
BEGIN
  IF p_cohort_status IS NULL
     OR p_cohort_status NOT IN ('all', 'planned', 'active', 'completed', 'cancelled') THEN
    RAISE EXCEPTION 'Unknown cohort status filter' USING ERRCODE = '22023';
  END IF;
  IF p_sort IS NULL OR p_sort NOT IN ('start_desc', 'name_asc', 'program_asc') THEN
    RAISE EXCEPTION 'Unknown cohort report sort' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 OR p_offset IS NULL OR p_offset < 0
     OR p_offset > 100000 THEN
    RAISE EXCEPTION 'Invalid page' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view reports' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    WITH page AS (
      SELECT k.id AS kid, k.name::text AS kname, k.status::text AS kstatus, k.start_date AS sd,
             k.end_date AS ed, k.program_id AS pid, p.name::text AS pname,
             (count(*) OVER ())::integer AS total,
             row_number() OVER (
               ORDER BY CASE WHEN p_sort = 'start_desc' THEN k.start_date END DESC,
                        CASE WHEN p_sort = 'program_asc' THEN lower(p.name::text) END ASC,
                        lower(k.name::text), k.id) AS rn
        FROM public.cohorts k
        JOIN public.programs p ON p.organization_id = k.organization_id AND p.id = k.program_id
       WHERE k.organization_id = p_org_id
         AND (p_program_id IS NULL OR k.program_id = p_program_id)
         AND (p_cohort_id IS NULL OR k.id = p_cohort_id)
         AND (p_cohort_status = 'all' OR k.status::text = p_cohort_status)
       ORDER BY rn
       LIMIT p_limit OFFSET p_offset
    ),
    en AS (
      SELECT e.id AS eid, e.user_id AS uid, e.cohort_id AS kid, e.status AS st, x.eligible,
             x.met_n, x.assess_met
        FROM page
        JOIN public.enrollments e ON e.organization_id = p_org_id AND e.cohort_id = page.kid
       CROSS JOIN LATERAL (
         SELECT bool_and(v.eligible) AS eligible,
                count(*) FILTER (WHERE v.met)::integer AS met_n,
                count(*) FILTER (WHERE v.kind = 'pass_assessment' AND v.met)::integer AS assess_met
           FROM app.evaluate_eligibility(p_org_id, e.id) v) x
    ),
    es AS (
      SELECT en.kid, count(DISTINCT en.uid)::integer AS learners,
             count(*) FILTER (WHERE en.st = 'active')::integer AS active,
             count(*) FILTER (WHERE en.st = 'completed')::integer AS completed,
             count(*) FILTER (WHERE en.st = 'withdrawn')::integer AS withdrawn,
             round(avg(en.met_n) FILTER (WHERE en.st <> 'withdrawn'), 1) AS avg_met,
             coalesce(sum(en.assess_met) FILTER (WHERE en.st <> 'withdrawn'), 0)::integer AS passes,
             count(DISTINCT en.uid) FILTER (WHERE en.eligible)::integer AS elig_l
        FROM en GROUP BY en.kid
    ),
    hs AS (
      SELECT en.kid, sum(h.minutes)::bigint AS approved
        FROM en
        JOIN public.hour_entries h
          ON h.organization_id = p_org_id AND h.enrollment_id = en.eid
         AND h.learner_user_id = en.uid AND h.status = 'approved'
       GROUP BY en.kid
    ),
    rq AS (
      SELECT r.program_id AS pid, count(*)::integer AS total,
             count(*) FILTER (WHERE r.kind = 'pass_assessment')::integer AS assess
        FROM public.credential_requirements r
       WHERE r.organization_id = p_org_id AND r.status = 'active'
         AND r.program_id IN (SELECT page.pid FROM page)
       GROUP BY r.program_id
    ),
    cs AS (
      SELECT en.kid,
             count(*) FILTER (WHERE app.certificate_state(c.status, c.expires_at) = 'valid')::integer AS valid,
             count(*) FILTER (WHERE app.certificate_state(c.status, c.expires_at) = 'expired')::integer AS expired,
             count(*) FILTER (WHERE c.status = 'revoked')::integer AS revoked
        FROM en
        JOIN public.certificates c ON c.organization_id = p_org_id AND c.enrollment_id = en.eid
       GROUP BY en.kid
    )
    SELECT page.kid, page.kname, page.kstatus, page.sd, page.ed, page.pid, page.pname,
           coalesce(es.learners, 0), coalesce(es.active, 0), coalesce(es.completed, 0),
           coalesce(es.withdrawn, 0), coalesce(rq.total, 0), es.avg_met,
           coalesce(hs.approved, 0), coalesce(rq.assess, 0), coalesce(es.passes, 0),
           coalesce(es.elig_l, 0), coalesce(cs.valid, 0), coalesce(cs.expired, 0),
           coalesce(cs.revoked, 0), page.total
      FROM page
      LEFT JOIN es ON es.kid = page.kid
      LEFT JOIN hs ON hs.kid = page.kid
      LEFT JOIN rq ON rq.pid = page.pid
      LEFT JOIN cs ON cs.kid = page.kid
     ORDER BY page.rn;
END $$;

-- ---------------------------------------------------------------- C. learner progress
-- One page of enrollments (a learner in two cohorts has two rows).
--   p_learner             name or email contains (literal, case-insensitive), 1-100 characters
--   p_enrollment_status   all | active | completed | withdrawn
--   p_assessment_status   all | none_required | passed_all | in_progress
--   p_eligibility         all | eligible | requirements_not_met | withdrawn | no_requirements
--   p_certificate_status  all | none | valid | expired | revoked (the enrollment's LATEST
--                         certificate)
--   p_sort                learner_asc | program_asc | enrolled_desc | eligibility_asc
-- Learner name and email follow the existing screens (users RLS, app.shares_current_org): shown
-- while the learner has a membership row in this organization, otherwise NULL ("(former
-- member)" on screen) - and then the learner search cannot match them either. The withdrawal
-- reason is returned, never the withdrawal note.
CREATE FUNCTION app.report_learners(p_org_id uuid, p_program_id uuid, p_cohort_id uuid,
                                    p_learner text, p_enrollment_status text,
                                    p_assessment_status text, p_eligibility text,
                                    p_certificate_status text, p_sort text, p_limit integer,
                                    p_offset integer)
  RETURNS TABLE (enrollment_id uuid, learner_name text, learner_email text, program_id uuid,
                 program_name text, cohort_id uuid, cohort_name text, enrollment_status text,
                 enrolled_on date, completed_on date, withdrawn_on date,
                 withdrawal_reason text, required_minutes integer, approved_minutes integer,
                 pending_minutes integer, requirements_met integer, requirements_total integer,
                 assessments_passed integer, assessments_required integer,
                 assessment_status text, eligibility_status text, certificate_number text,
                 certificate_status text, certificate_expires_on date, total_count integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  SET plan_cache_mode = force_custom_plan
  AS $$
#variable_conflict use_column
DECLARE
  v_learner text;
  v_page_first boolean;
BEGIN
  IF p_enrollment_status IS NULL
     OR p_enrollment_status NOT IN ('all', 'active', 'completed', 'withdrawn') THEN
    RAISE EXCEPTION 'Unknown enrollment status filter' USING ERRCODE = '22023';
  END IF;
  IF p_assessment_status IS NULL
     OR p_assessment_status NOT IN ('all', 'none_required', 'passed_all', 'in_progress') THEN
    RAISE EXCEPTION 'Unknown assessment status filter' USING ERRCODE = '22023';
  END IF;
  IF p_eligibility IS NULL OR p_eligibility NOT IN ('all', 'eligible', 'requirements_not_met',
                                                    'withdrawn', 'no_requirements') THEN
    RAISE EXCEPTION 'Unknown eligibility filter' USING ERRCODE = '22023';
  END IF;
  IF p_certificate_status IS NULL
     OR p_certificate_status NOT IN ('all', 'none', 'valid', 'expired', 'revoked') THEN
    RAISE EXCEPTION 'Unknown certificate status filter' USING ERRCODE = '22023';
  END IF;
  IF p_sort IS NULL OR p_sort NOT IN ('learner_asc', 'program_asc', 'enrolled_desc',
                                      'eligibility_asc') THEN
    RAISE EXCEPTION 'Unknown learner report sort' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 OR p_offset IS NULL OR p_offset < 0
     OR p_offset > 100000 THEN
    RAISE EXCEPTION 'Invalid page' USING ERRCODE = '22023';
  END IF;
  IF char_length(p_learner) > 100 THEN
    RAISE EXCEPTION 'Search text is too long' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view reports' USING ERRCODE = '42501';
  END IF;

  v_learner := replace(replace(replace(NULLIF(btrim(p_learner), ''), '\', '\'), '%', '\%'),
                       '_', '\_');
  -- Without an eligibility/assessment/certificate filter or the eligibility sort, the page is
  -- chosen from enrollment columns first and only its rows are evaluated. Otherwise every
  -- enrollment in scope must be evaluated before filtering, sorting and paging.
  v_page_first := p_assessment_status = 'all' AND p_eligibility = 'all'
                  AND p_certificate_status = 'all' AND p_sort <> 'eligibility_asc';

  RETURN QUERY
    WITH scope AS MATERIALIZED (
      SELECT e.id AS eid, e.status::text AS st, e.created_at, e.completed_at, e.withdrawn_at,
             e.withdrawal_reason::text AS wr, k.id AS kid, k.name::text AS kname,
             k.program_id AS pid, p.name::text AS pname,
             CASE WHEN m.user_id IS NOT NULL THEN u.name::text END AS uname,
             CASE WHEN m.user_id IS NOT NULL THEN u.email::text END AS uemail
        FROM public.enrollments e
        JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
        JOIN public.programs p ON p.organization_id = k.organization_id AND p.id = k.program_id
        JOIN public.users u ON u.id = e.user_id
        LEFT JOIN public.memberships m ON m.organization_id = p_org_id AND m.user_id = e.user_id
       WHERE e.organization_id = p_org_id
         AND (p_program_id IS NULL OR k.program_id = p_program_id)
         AND (p_cohort_id IS NULL OR e.cohort_id = p_cohort_id)
         AND (p_enrollment_status = 'all' OR e.status::text = p_enrollment_status)
         AND (v_learner IS NULL
              OR (m.user_id IS NOT NULL AND (u.name::text ILIKE '%' || v_learner || '%'
                                             OR u.email::text ILIKE '%' || v_learner || '%')))
    ),
    cand AS MATERIALIZED (
      -- page-first: this page only (total = every row in scope); otherwise every row in scope.
      SELECT s.*, (count(*) OVER ())::integer AS scope_total
        FROM scope s
       ORDER BY CASE WHEN p_sort = 'program_asc' THEN lower(s.pname) END ASC,
                CASE WHEN p_sort = 'enrolled_desc' THEN s.created_at END DESC,
                lower(coalesce(s.uname, '')), lower(s.pname), lower(s.kname), s.eid
       LIMIT CASE WHEN v_page_first THEN p_limit END
      OFFSET CASE WHEN v_page_first THEN p_offset ELSE 0 END
    ),
    facts AS (
      SELECT c.*, f.required_minutes, f.approved_minutes, f.pending_minutes,
             f.requirements_met, f.requirements_total, f.assessments_passed,
             f.assessments_required, f.eligibility_status, f.certificate_number,
             f.certificate_status, f.certificate_expires_at,
             CASE WHEN f.assessments_required = 0 THEN 'none_required'
                  WHEN f.assessments_passed >= f.assessments_required THEN 'passed_all'
                  ELSE 'in_progress' END AS assess_st
        FROM cand c
        JOIN app.report_enrollment_facts(p_org_id, ARRAY(SELECT cand.eid FROM cand)) f
          ON f.enrollment_id = c.eid
    )
    SELECT x.eid, x.uname, x.uemail, x.pid, x.pname, x.kid, x.kname, x.st,
           (x.created_at AT TIME ZONE 'UTC')::date, (x.completed_at AT TIME ZONE 'UTC')::date,
           (x.withdrawn_at AT TIME ZONE 'UTC')::date, x.wr, x.required_minutes,
           x.approved_minutes, x.pending_minutes, x.requirements_met, x.requirements_total,
           x.assessments_passed, x.assessments_required, x.assess_st, x.eligibility_status,
           x.certificate_number, x.certificate_status,
           (x.certificate_expires_at AT TIME ZONE 'UTC')::date,
           CASE WHEN v_page_first THEN x.scope_total ELSE (count(*) OVER ())::integer END
      FROM facts x
     WHERE (p_assessment_status = 'all' OR x.assess_st = p_assessment_status)
       AND (p_eligibility = 'all' OR x.eligibility_status = p_eligibility)
       AND (p_certificate_status = 'all' OR x.certificate_status = p_certificate_status)
     ORDER BY CASE WHEN p_sort = 'program_asc' THEN lower(x.pname) END ASC,
              CASE WHEN p_sort = 'enrolled_desc' THEN x.created_at END DESC,
              CASE WHEN p_sort = 'eligibility_asc' THEN
                CASE x.eligibility_status WHEN 'eligible' THEN 0 WHEN 'requirements_not_met' THEN 1
                                          WHEN 'no_requirements' THEN 2 ELSE 3 END END ASC,
              lower(coalesce(x.uname, '')), lower(x.pname), lower(x.kname), x.eid
     LIMIT p_limit OFFSET CASE WHEN v_page_first THEN 0 ELSE p_offset END;
END $$;

-- -------------------------------------------------------------- D1. hours summary
-- One page of enrollment x category rows (only categories with at least one entry).
--   submitted_minutes  every entry except withdrawn ones (submitted+approved+rejected+revoked)
--   approved_minutes   approved only; pending = submitted; rejected; withdrawn; revoked
--   p_category         all | classroom | practical | online | supervised_placement | other
--   p_sort             learner_asc | program_asc | approved_desc
CREATE FUNCTION app.report_hours_summary(p_org_id uuid, p_program_id uuid, p_cohort_id uuid,
                                         p_learner text, p_category text, p_sort text,
                                         p_limit integer, p_offset integer)
  RETURNS TABLE (enrollment_id uuid, learner_name text, learner_email text, program_id uuid,
                 program_name text, cohort_id uuid, cohort_name text, category text,
                 submitted_minutes integer, approved_minutes integer, pending_minutes integer,
                 rejected_minutes integer, withdrawn_minutes integer, revoked_minutes integer,
                 total_count integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  SET plan_cache_mode = force_custom_plan
  AS $$
#variable_conflict use_column
DECLARE
  v_learner text;
BEGIN
  IF p_category IS NULL OR p_category NOT IN ('all', 'classroom', 'practical', 'online',
                                              'supervised_placement', 'other') THEN
    RAISE EXCEPTION 'Unknown category filter' USING ERRCODE = '22023';
  END IF;
  IF p_sort IS NULL OR p_sort NOT IN ('learner_asc', 'program_asc', 'approved_desc') THEN
    RAISE EXCEPTION 'Unknown hours report sort' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 OR p_offset IS NULL OR p_offset < 0
     OR p_offset > 100000 THEN
    RAISE EXCEPTION 'Invalid page' USING ERRCODE = '22023';
  END IF;
  IF char_length(p_learner) > 100 THEN
    RAISE EXCEPTION 'Search text is too long' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view reports' USING ERRCODE = '42501';
  END IF;

  v_learner := replace(replace(replace(NULLIF(btrim(p_learner), ''), '\', '\\'), '%', '\%'),
                       '_', '\_');

  RETURN QUERY
    WITH g AS (
      SELECT e.id AS eid, h.category AS cat,
             CASE WHEN m.user_id IS NOT NULL THEN u.name::text END AS uname,
             CASE WHEN m.user_id IS NOT NULL THEN u.email::text END AS uemail,
             k.program_id AS pid, p.name::text AS pname, k.id AS kid, k.name::text AS kname,
             coalesce(sum(h.minutes) FILTER (WHERE h.status <> 'withdrawn'), 0)::integer AS sub,
             coalesce(sum(h.minutes) FILTER (WHERE h.status = 'approved'), 0)::integer AS appr,
             coalesce(sum(h.minutes) FILTER (WHERE h.status = 'submitted'), 0)::integer AS pen,
             coalesce(sum(h.minutes) FILTER (WHERE h.status = 'rejected'), 0)::integer AS rej,
             coalesce(sum(h.minutes) FILTER (WHERE h.status = 'withdrawn'), 0)::integer AS wd,
             coalesce(sum(h.minutes) FILTER (WHERE h.status = 'revoked'), 0)::integer AS rev
        FROM public.enrollments e
        JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
        JOIN public.programs p ON p.organization_id = k.organization_id AND p.id = k.program_id
        JOIN public.users u ON u.id = e.user_id
        LEFT JOIN public.memberships m ON m.organization_id = p_org_id AND m.user_id = e.user_id
        JOIN public.hour_entries h
          ON h.organization_id = e.organization_id AND h.enrollment_id = e.id
         AND h.learner_user_id = e.user_id
       WHERE e.organization_id = p_org_id
         AND (p_program_id IS NULL OR k.program_id = p_program_id)
         AND (p_cohort_id IS NULL OR e.cohort_id = p_cohort_id)
         AND (p_category = 'all' OR h.category::text = p_category)
         AND (v_learner IS NULL
              OR (m.user_id IS NOT NULL AND (u.name::text ILIKE '%' || v_learner || '%'
                                             OR u.email::text ILIKE '%' || v_learner || '%')))
       GROUP BY e.id, h.category, m.user_id, u.name, u.email, k.program_id, p.name, k.id, k.name
    )
    SELECT g.eid, g.uname, g.uemail, g.pid, g.pname, g.kid, g.kname, g.cat::text, g.sub, g.appr,
           g.pen, g.rej, g.wd, g.rev, (count(*) OVER ())::integer
      FROM g
     ORDER BY CASE WHEN p_sort = 'program_asc' THEN lower(g.pname) END ASC,
              CASE WHEN p_sort = 'approved_desc' THEN g.appr END DESC,
              lower(coalesce(g.uname, '')), lower(g.pname), lower(g.kname), g.eid, g.cat::text
     LIMIT p_limit OFFSET p_offset;
END $$;

-- -------------------------------------------------------------- D2. hours entries
-- One page of hour entries. No description, review note or revocation reason.
--   p_status            all | submitted | approved | rejected | withdrawn | revoked
--   p_submitted_*       on created_at (UTC days, inclusive)
--   p_approved_*        on reviewed_at of APPROVED entries only (UTC days, inclusive): when set,
--                       only approved entries can match
--   p_sort              activity_desc | submitted_desc | learner_asc
--   reviewer_name       NULL when nobody reviewed it or the reviewer has no membership row in
--                       this organization any more (the screens' "(former member)" rule)
CREATE FUNCTION app.report_hours_entries(p_org_id uuid, p_program_id uuid, p_cohort_id uuid,
                                         p_learner text, p_category text, p_status text,
                                         p_submitted_from date, p_submitted_to date,
                                         p_approved_from date, p_approved_to date,
                                         p_sort text, p_limit integer, p_offset integer)
  RETURNS TABLE (hour_entry_id uuid, enrollment_id uuid, learner_name text,
                 learner_email text, program_id uuid, program_name text, cohort_id uuid,
                 cohort_name text, activity_date date, category text, minutes integer,
                 status text, submitted_at timestamptz, reviewed_at timestamptz,
                 reviewer_name text, revoked_at timestamptz, total_count integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  SET plan_cache_mode = force_custom_plan
  AS $$
#variable_conflict use_column
DECLARE
  v_learner text;
BEGIN
  IF p_category IS NULL OR p_category NOT IN ('all', 'classroom', 'practical', 'online',
                                              'supervised_placement', 'other') THEN
    RAISE EXCEPTION 'Unknown category filter' USING ERRCODE = '22023';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('all', 'submitted', 'approved', 'rejected',
                                          'withdrawn', 'revoked') THEN
    RAISE EXCEPTION 'Unknown approval status filter' USING ERRCODE = '22023';
  END IF;
  IF p_sort IS NULL OR p_sort NOT IN ('activity_desc', 'submitted_desc', 'learner_asc') THEN
    RAISE EXCEPTION 'Unknown hours report sort' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 OR p_offset IS NULL OR p_offset < 0
     OR p_offset > 100000 THEN
    RAISE EXCEPTION 'Invalid page' USING ERRCODE = '22023';
  END IF;
  IF p_submitted_from > p_submitted_to OR p_approved_from > p_approved_to THEN
    RAISE EXCEPTION 'Invalid date range' USING ERRCODE = '22023';
  END IF;
  IF char_length(p_learner) > 100 THEN
    RAISE EXCEPTION 'Search text is too long' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view reports' USING ERRCODE = '42501';
  END IF;

  v_learner := replace(replace(replace(NULLIF(btrim(p_learner), ''), '\', '\\'), '%', '\%'),
                       '_', '\_');

  RETURN QUERY
    SELECT h.id, e.id, CASE WHEN m.user_id IS NOT NULL THEN u.name::text END,
           CASE WHEN m.user_id IS NOT NULL THEN u.email::text END, k.program_id, p.name::text, k.id,
           k.name::text, h.activity_date, h.category::text, h.minutes, h.status::text,
           h.created_at, h.reviewed_at,
           CASE WHEN rm.user_id IS NOT NULL THEN r.name::text END,
           h.revoked_at, (count(*) OVER ())::integer
      FROM public.hour_entries h
      JOIN public.enrollments e
        ON e.organization_id = h.organization_id AND e.id = h.enrollment_id
       AND e.user_id = h.learner_user_id
      JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
      JOIN public.programs p ON p.organization_id = k.organization_id AND p.id = k.program_id
      JOIN public.users u ON u.id = e.user_id
      LEFT JOIN public.memberships m ON m.organization_id = p_org_id AND m.user_id = e.user_id
      LEFT JOIN public.users r ON r.id = h.reviewed_by_user_id
      LEFT JOIN public.memberships rm
        ON rm.organization_id = p_org_id AND rm.user_id = h.reviewed_by_user_id
     WHERE h.organization_id = p_org_id
       AND (p_program_id IS NULL OR k.program_id = p_program_id)
       AND (p_cohort_id IS NULL OR e.cohort_id = p_cohort_id)
       AND (p_category = 'all' OR h.category::text = p_category)
       AND (p_status = 'all' OR h.status::text = p_status)
       AND (v_learner IS NULL
            OR (m.user_id IS NOT NULL AND (u.name::text ILIKE '%' || v_learner || '%'
                                           OR u.email::text ILIKE '%' || v_learner || '%')))
       AND (p_submitted_from IS NULL
            OR h.created_at >= (p_submitted_from::timestamp AT TIME ZONE 'UTC'))
       AND (p_submitted_to IS NULL
            OR h.created_at < ((p_submitted_to + 1)::timestamp AT TIME ZONE 'UTC'))
       AND (p_approved_from IS NULL
            OR (h.status = 'approved'
                AND h.reviewed_at >= (p_approved_from::timestamp AT TIME ZONE 'UTC')))
       AND (p_approved_to IS NULL
            OR (h.status = 'approved'
                AND h.reviewed_at < ((p_approved_to + 1)::timestamp AT TIME ZONE 'UTC')))
     ORDER BY CASE WHEN p_sort = 'activity_desc' THEN h.activity_date END DESC,
              CASE WHEN p_sort = 'learner_asc' THEN lower(coalesce(CASE WHEN m.user_id IS NOT NULL THEN u.name::text END, '')) END ASC,
              h.created_at DESC, h.id
     LIMIT p_limit OFFSET p_offset;
END $$;

-- ------------------------------------------------------------------ E. certificates
-- The certificate register's rows (app.certificate_register, 0034: same filters, same order,
-- same total - no second implementation) with the holder's email added (screens' rule: NULL once
-- the holder has no membership row here; the holder NAME is the register's, unchanged) and the
-- state shown as one status: valid | expiring_30 | expiring_60 | expiring_90 | expired | revoked. Dates are
-- UTC dates. Never the verification code or the revocation reason.
CREATE FUNCTION app.report_certificates(
    p_org_id uuid, p_status text, p_program_id uuid, p_learner text, p_number text,
    p_issued_from date, p_issued_to date, p_expires_from date, p_expires_to date,
    p_sort text, p_limit integer, p_offset integer)
  RETURNS TABLE (certificate_id uuid, enrollment_id uuid, certificate_number text,
                 learner_name text, learner_email text, program_id uuid, program_name text,
                 certificate_title text, issued_on date, expires_on date,
                 days_remaining integer, status text, revoked_on date, total_count integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  SET plan_cache_mode = force_custom_plan
  AS $$
#variable_conflict use_column
BEGIN
  -- Org/user and role first here (the register validates the filters itself, with the same
  -- codes); the register then repeats every check.
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    -- Still reject invalid filters exactly like the register (validation never depends on
    -- the session).
    PERFORM 1 FROM app.certificate_register(p_org_id, p_status, p_program_id, p_learner,
                                            p_number, p_issued_from, p_issued_to,
                                            p_expires_from, p_expires_to, p_sort, p_limit,
                                            p_offset);
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    -- Filters are validated before the role, as in every report: let the register validate
    -- (an invalid filter raises 22023 from it); its own role refusal is replaced by ours.
    BEGIN
      PERFORM 1 FROM app.certificate_register(p_org_id, p_status, p_program_id, p_learner,
                                              p_number, p_issued_from, p_issued_to,
                                              p_expires_from, p_expires_to, p_sort, p_limit,
                                              p_offset);
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
    RAISE EXCEPTION 'Only coordinators, admins and owners can view reports' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    SELECT g.certificate_id, g.enrollment_id, g.certificate_number, g.holder_name,
           CASE WHEN m.user_id IS NOT NULL THEN u.email::text END, g.program_id, g.program_name, g.certificate_title,
           (g.issued_at AT TIME ZONE 'UTC')::date, (g.expires_at AT TIME ZONE 'UTC')::date,
           CASE WHEN g.state = 'revoked' THEN NULL ELSE g.days_remaining END,
           CASE WHEN g.state <> 'valid' THEN g.state
                WHEN g.expiry_window IS NOT NULL THEN 'expiring_' || g.expiry_window::text
                ELSE 'valid' END,
           (g.revoked_at AT TIME ZONE 'UTC')::date, g.total_count
      FROM app.certificate_register(p_org_id, p_status, p_program_id, p_learner, p_number,
                                    p_issued_from, p_issued_to, p_expires_from, p_expires_to,
                                    p_sort, p_limit, p_offset) WITH ORDINALITY g
      JOIN public.certificates c ON c.organization_id = p_org_id AND c.id = g.certificate_id
      JOIN public.users u ON u.id = c.learner_user_id
      LEFT JOIN public.memberships m ON m.organization_id = p_org_id AND m.user_id = c.learner_user_id
     ORDER BY g.ordinality;
END $$;

-- ---------------------------------------------------------------------- my report
-- The session user's OWN enrollments in the session's organization (learner path: own
-- enrollment of the current learner membership, app.learner_can_view_hours - the same rule as
-- their hours, progress and certificates), newest first. Staff, other users, a wrong
-- organization or no session get NO rows. No email, withdrawal reason or anything of others.
-- Hours by category, assessment attempts and certificates come from the existing learner
-- functions (ledger, app.my_assessment_attempts, app.my_certificates).
CREATE FUNCTION app.my_report(p_org_id uuid)
  RETURNS TABLE (enrollment_id uuid, program_id uuid, program_name text, cohort_id uuid,
                 cohort_name text, enrollment_status text, enrolled_on date,
                 completed_on date, withdrawn_on date, required_minutes integer,
                 approved_minutes integer, pending_minutes integer, requirements_met integer,
                 requirements_total integer, assessments_passed integer,
                 assessments_required integer, assessment_status text,
                 eligibility_status text, certificate_number text, certificate_status text,
                 certificate_expires_on date)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT e.id, k.program_id, p.name::text, k.id, k.name::text, e.status::text,
           (e.created_at AT TIME ZONE 'UTC')::date, (e.completed_at AT TIME ZONE 'UTC')::date,
           (e.withdrawn_at AT TIME ZONE 'UTC')::date, f.required_minutes, f.approved_minutes,
           f.pending_minutes, f.requirements_met, f.requirements_total, f.assessments_passed,
           f.assessments_required,
           CASE WHEN f.assessments_required = 0 THEN 'none_required'
                WHEN f.assessments_passed >= f.assessments_required THEN 'passed_all'
                ELSE 'in_progress' END,
           f.eligibility_status, f.certificate_number, f.certificate_status,
           (f.certificate_expires_at AT TIME ZONE 'UTC')::date
      FROM public.enrollments e
      JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
      JOIN public.programs p ON p.organization_id = k.organization_id AND p.id = k.program_id
      JOIN app.report_enrollment_facts(
             p_org_id,
             ARRAY(SELECT x.id FROM public.enrollments x
                    WHERE p_org_id = app.current_org_id()
                      AND app.current_user_id() IS NOT NULL
                      AND x.organization_id = p_org_id
                      AND x.user_id = app.current_user_id()
                      AND app.learner_can_view_hours(p_org_id, x.id))) f
        ON f.enrollment_id = e.id
     WHERE e.organization_id = p_org_id
     ORDER BY e.created_at DESC, e.id $$;

REVOKE ALL ON FUNCTION
  app.report_enrollment_facts(uuid, uuid[]),
  app.report_completion(uuid, uuid, uuid),
  app.report_cohorts(uuid, uuid, uuid, text, text, integer, integer),
  app.report_learners(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer),
  app.report_hours_summary(uuid, uuid, uuid, text, text, text, integer, integer),
  app.report_hours_entries(uuid, uuid, uuid, text, text, text, date, date, date, date, text,
                           integer, integer),
  app.report_certificates(uuid, text, uuid, text, text, date, date, date, date, text, integer,
                          integer),
  app.my_report(uuid) FROM PUBLIC;
-- The helper is deliberately NOT granted: only the functions above (owned by this role) call it.
GRANT EXECUTE ON FUNCTION
  app.report_completion(uuid, uuid, uuid),
  app.report_cohorts(uuid, uuid, uuid, text, text, integer, integer),
  app.report_learners(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer),
  app.report_hours_summary(uuid, uuid, uuid, text, text, text, integer, integer),
  app.report_hours_entries(uuid, uuid, uuid, text, text, text, date, date, date, date, text,
                           integer, integer),
  app.report_certificates(uuid, text, uuid, text, text, date, date, date, date, text, integer,
                          integer),
  app.my_report(uuid) TO credentialtrack_app;

RESET ROLE;
