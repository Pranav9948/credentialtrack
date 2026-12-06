CREATE INDEX "certificates_org_issued_idx" ON "certificates" USING btree ("organization_id","issued_at" DESC NULLS LAST,"id");--> statement-breakpoint
-- =====================================================================================
-- Stage 11.10: certificate screens and API - read-only trusted functions for the staff
-- certificate register, a certificate's staff detail and history, and a learner's own
-- certificates. Nothing here changes data; issuance (0030), documents (0031), expiry (0032) and
-- revocation (0033) are unchanged.
--
--   who        register, detail, history: owner, admin, coordinator (certificates:issue - the
--              same managers as the Stage 11.8 lists). Assessors keep their Stage 11.6 view of
--              one enrollment's certificates; learners use app.my_certificates (their own only).
--   tenant     every function serves the session's organization only: a different or missing
--              organization/user returns NO rows (no existence leak); a member without the
--              role gets 42501.
--   filters    validated here (unknown values -> 22023), applied in SQL; text searches are
--              literal substrings (LIKE wildcards escaped), so input can never change the query.
--   paging     LIMIT/OFFSET (1..100 rows, offset <= 100,000), stable order with the id as the
--              final tie-breaker; total_count = all matching rows (window count).
--   private    never the verification code or the document storage key. The revocation reason
--              only in app.certificate_detail (managers - as app.certificate_revocations, 0033).
--              History rows carry the action, time and actor's name only - never audit details.
-- =====================================================================================

SET ROLE credentialtrack_rls;

-- One page of the register. p_status: all | valid (not expired, not revoked; includes
-- expiring soon) | expiring_30 | expiring_60 | expiring_90 (cumulative windows) | expired |
-- revoked | no_expiry. Dates are UTC calendar days, inclusive. A revoked certificate is only
-- ever matched by 'all' and 'revoked'.
CREATE FUNCTION app.certificate_register(
    p_org_id uuid, p_status text, p_program_id uuid, p_learner text, p_number text,
    p_issued_from date, p_issued_to date, p_expires_from date, p_expires_to date,
    p_sort text, p_limit integer, p_offset integer)
  RETURNS TABLE (certificate_id uuid, enrollment_id uuid, certificate_number text,
                 certificate_title text, holder_name text, program_id uuid, program_name text,
                 issued_at timestamptz, expires_at timestamptz, revoked_at timestamptz,
                 state text, expiry_window integer, days_remaining integer,
                 total_count integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := now();
  v_hours integer;
  v_learner text;
  v_number text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('all', 'valid', 'expiring_30', 'expiring_60',
                                          'expiring_90', 'expired', 'revoked', 'no_expiry') THEN
    RAISE EXCEPTION 'Unknown certificate filter' USING ERRCODE = '22023';
  END IF;
  IF p_sort IS NULL OR p_sort NOT IN ('issued_desc', 'issued_asc', 'expiry_asc', 'number_asc',
                                      'holder_asc') THEN
    RAISE EXCEPTION 'Unknown certificate sort' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 OR p_offset IS NULL OR p_offset < 0
     OR p_offset > 100000 THEN
    RAISE EXCEPTION 'Invalid page' USING ERRCODE = '22023';
  END IF;
  IF p_issued_from > p_issued_to OR p_expires_from > p_expires_to THEN
    RAISE EXCEPTION 'Invalid date range' USING ERRCODE = '22023';
  END IF;
  IF char_length(p_learner) > 100 OR char_length(p_number) > 40 THEN
    RAISE EXCEPTION 'Search text is too long' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view the certificate register'
      USING ERRCODE = '42501';
  END IF;

  v_hours := CASE p_status WHEN 'expiring_30' THEN 720 WHEN 'expiring_60' THEN 1440
                           WHEN 'expiring_90' THEN 2160 END;
  -- Literal substring search: escape the LIKE wildcards and the escape character itself.
  v_learner := replace(replace(replace(NULLIF(btrim(p_learner), ''), '\', '\\'), '%', '\%'),
                       '_', '\_');
  v_number := replace(replace(replace(NULLIF(btrim(p_number), ''), '\', '\\'), '%', '\%'),
                      '_', '\_');

  RETURN QUERY
    SELECT c.id, c.enrollment_id, c.certificate_number::text, c.title::text, u.name::text,
           c.program_id, p.name::text, c.issued_at, c.expires_at, c.revoked_at,
           app.certificate_state(c.status, c.expires_at),
           app.certificate_expiry_window(c.status, c.expires_at),
           app.certificate_days_remaining(c.expires_at), (count(*) OVER ())::integer
      FROM public.certificates c
      JOIN public.users u ON u.id = c.learner_user_id
      JOIN public.programs p ON p.organization_id = c.organization_id AND p.id = c.program_id
     WHERE c.organization_id = p_org_id
       AND (p_program_id IS NULL OR c.program_id = p_program_id)
       AND (v_learner IS NULL OR u.name::text ILIKE '%' || v_learner || '%'
            OR u.email::text ILIKE '%' || v_learner || '%')
       AND (v_number IS NULL OR c.certificate_number::text ILIKE '%' || v_number || '%')
       AND (p_issued_from IS NULL
            OR c.issued_at >= (p_issued_from::timestamp AT TIME ZONE 'UTC'))
       AND (p_issued_to IS NULL
            OR c.issued_at < ((p_issued_to + 1)::timestamp AT TIME ZONE 'UTC'))
       AND (p_expires_from IS NULL
            OR c.expires_at >= (p_expires_from::timestamp AT TIME ZONE 'UTC'))
       AND (p_expires_to IS NULL
            OR c.expires_at < ((p_expires_to + 1)::timestamp AT TIME ZONE 'UTC'))
       AND CASE
             WHEN p_status = 'all' THEN true
             WHEN p_status = 'valid' THEN
               c.status = 'valid' AND (c.expires_at IS NULL OR c.expires_at > v_now)
             WHEN v_hours IS NOT NULL THEN
               c.status = 'valid' AND c.expires_at > v_now
               AND c.expires_at <= v_now + make_interval(hours => v_hours)
             WHEN p_status = 'expired' THEN c.status = 'valid' AND c.expires_at <= v_now
             WHEN p_status = 'revoked' THEN c.status = 'revoked'
             ELSE c.status = 'valid' AND c.expires_at IS NULL
           END
     ORDER BY CASE WHEN p_sort = 'issued_asc' THEN c.issued_at END ASC,
              CASE WHEN p_sort = 'expiry_asc' THEN c.expires_at END ASC NULLS LAST,
              CASE WHEN p_sort = 'number_asc' THEN c.certificate_number::text END ASC,
              CASE WHEN p_sort = 'holder_asc' THEN lower(u.name::text) END ASC,
              c.issued_at DESC, c.id
     LIMIT p_limit OFFSET p_offset;
END $$;

-- One certificate for staff: its details, the revocation details and whether a PDF has been
-- generated. NO rows when the session's organization/user differs or the certificate is not in
-- the organization. Never the verification code or the storage key.
CREATE FUNCTION app.certificate_detail(p_org_id uuid, p_certificate_id uuid)
  RETURNS TABLE (certificate_id uuid, enrollment_id uuid, certificate_number text,
                 certificate_title text, holder_name text, program_id uuid, program_name text,
                 issued_at timestamptz, expires_at timestamptz, state text,
                 expiry_window integer, days_remaining integer, requirement_count integer,
                 revoked_at timestamptz, revoked_by_name text, revocation_reason text,
                 document_created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
BEGIN
  IF p_org_id IS NULL OR p_certificate_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view the certificate register'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT c.id, c.enrollment_id, c.certificate_number::text, c.title::text, u.name::text,
           c.program_id, p.name::text, c.issued_at, c.expires_at,
           app.certificate_state(c.status, c.expires_at),
           app.certificate_expiry_window(c.status, c.expires_at),
           app.certificate_days_remaining(c.expires_at),
           jsonb_array_length(c.requirements_snapshot -> 'requirements'),
           c.revoked_at, r.name::text, c.revocation_reason::text, d.created_at
      FROM public.certificates c
      JOIN public.users u ON u.id = c.learner_user_id
      JOIN public.programs p ON p.organization_id = c.organization_id AND p.id = c.program_id
      LEFT JOIN public.users r ON r.id = c.revoked_by_user_id
      LEFT JOIN public.certificate_documents d
        ON d.organization_id = c.organization_id AND d.certificate_id = c.id
     WHERE c.organization_id = p_org_id AND c.id = p_certificate_id;
END $$;

-- A certificate's history for staff: its certificate.* audit events, oldest first (at most the
-- latest 200). Only the action, the time and the actor's name (NULL = the system, e.g. the
-- expiry job) - never the audit details. Same access rules as app.certificate_detail.
CREATE FUNCTION app.certificate_history(p_org_id uuid, p_certificate_id uuid)
  RETURNS TABLE (occurred_at timestamptz, action text, actor_name text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
BEGIN
  IF p_org_id IS NULL OR p_certificate_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view the certificate register'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.certificates c
                  WHERE c.organization_id = p_org_id AND c.id = p_certificate_id) THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT h.created_at, h.action::text, h.actor_name
      FROM (SELECT a.created_at, a.action, u.name::text AS actor_name, a.id
              FROM public.audit_events a
              LEFT JOIN public.users u ON u.id = a.actor_user_id
             WHERE a.organization_id = p_org_id
               AND a.target_type = 'certificate'
               AND a.target_id = p_certificate_id::text
               AND a.action IN ('certificate.issued', 'certificate.document_created',
                                'certificate.downloaded', 'certificate.download_denied',
                                'certificate.expiring_soon', 'certificate.expired',
                                'certificate.revoked')
             ORDER BY a.created_at DESC, a.id DESC
             LIMIT 200) h
     ORDER BY h.created_at, h.id;
END $$;

-- The session user's OWN certificates in the session's organization (any program), newest
-- first, with the same visibility as the certificates RLS policy (0030: learner_user_id = the
-- user and app.learner_can_view_hours) and whether the user may download each PDF now
-- (app.certificate_download_allowed, 0031). Never the verification code.
CREATE FUNCTION app.my_certificates(p_org_id uuid)
  RETURNS TABLE (certificate_id uuid, certificate_number text, certificate_title text,
                 program_name text, issued_at timestamptz, expires_at timestamptz,
                 revoked_at timestamptz, state text, expiry_window integer,
                 days_remaining integer, can_download boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT c.id, c.certificate_number::text, c.title::text, p.name::text, c.issued_at,
               c.expires_at, c.revoked_at, app.certificate_state(c.status, c.expires_at),
               app.certificate_expiry_window(c.status, c.expires_at),
               app.certificate_days_remaining(c.expires_at),
               app.certificate_download_allowed(c.organization_id, c.id)
          FROM public.certificates c
          JOIN public.programs p ON p.organization_id = c.organization_id AND p.id = c.program_id
         WHERE p_org_id = app.current_org_id()
           AND app.current_user_id() IS NOT NULL
           AND c.organization_id = p_org_id
           AND c.learner_user_id = app.current_user_id()
           AND app.learner_can_view_hours(c.organization_id, c.enrollment_id)
         ORDER BY c.issued_at DESC, c.id $$;

REVOKE ALL ON FUNCTION
  app.certificate_register(uuid, text, uuid, text, text, date, date, date, date, text, integer,
                           integer),
  app.certificate_detail(uuid, uuid), app.certificate_history(uuid, uuid),
  app.my_certificates(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.certificate_register(uuid, text, uuid, text, text, date, date, date, date, text, integer,
                           integer),
  app.certificate_detail(uuid, uuid), app.certificate_history(uuid, uuid),
  app.my_certificates(uuid) TO credentialtrack_app;

RESET ROLE;
