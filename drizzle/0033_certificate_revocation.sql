ALTER TABLE "certificates" ADD CONSTRAINT "certificates_revocation_reason_format" CHECK ("certificates"."revocation_reason" IS NULL
       OR (char_length("certificates"."revocation_reason") BETWEEN 5 AND 500
           AND "certificates"."revocation_reason" !~ '^[[:space:]]|[[:space:]]$'
           AND "certificates"."revocation_reason" !~ '[[:cntrl:]]'));--> statement-breakpoint
-- =====================================================================================
-- Stage 11.9: certificate revocation - the trusted revoking function and staff-only access to
-- the revocation details. The lifecycle itself was already enforced by 0030 and is unchanged:
--
--   lifecycle  certificates_guard (0030) allows exactly ONE change in a certificate's life:
--              valid -> revoked, with a reason, stamping revoked_at = now() and
--              revoked_by_user_id = the session user. A revoked certificate can never change
--              again (not back to valid, not a new reason/actor/date) - for every role, even a
--              superuser's UPDATE. Nothing is ever deleted (no DELETE privilege for the app or
--              helper role). The number, verification code, title, dates, snapshot and the
--              stored PDF (certificate_documents, insert-only) are untouched by revocation.
--   who        owner, admin, coordinator (certificates:issue - exactly the roles that issue).
--              Assessors and learners: never. Only in the session's organization.
--   reason     trimmed; 5..500 characters; one line, no control characters. Checked by
--              app.revoke_certificate AND by the table constraint certificates_revocation_
--              reason_format (above), so no other path can store a malformed reason.
--   expired    an expired (still valid-status) certificate may be revoked too: revocation is a
--              statement about the record ("must not be relied on"), not about its expiry.
--   repeat     a second attempt on a revoked certificate is refused ("already revoked") and
--              changes nothing: the original reason, actor and time stay; no second audit event.
--   race       the certificate row is locked FOR UPDATE: of two simultaneous revocations one
--              wins; the other waits, re-reads the row as revoked and is refused. The expiry
--              job takes the row FOR SHARE SKIP LOCKED: it either flags before the revocation
--              (a true historical fact; the revocation then waits) or skips the locked row and
--              never flags it once revoked.
--   private    the revocation REASON stays private: the app role still cannot read the column
--              (0030 column privileges); app.certificate_revocations returns it to owner, admin
--              and coordinator only. Public verification shows "revoked" and the date, never
--              the reason (0031, unchanged).
-- Audit: certificate.revoked in the same transaction (if it fails, nothing is revoked):
-- certificateId, certificateNumber, enrollmentId, revokedAt, previousState (valid|expired).
-- Never the verification code. The reason itself is stored on the certificate (the historical
-- record), not copied into the audit trail.
-- =====================================================================================

SET ROLE credentialtrack_rls;

-- Revoke one certificate. Returns ONE row, or NO rows when the session's organization/user is
-- missing or different, or the certificate is not in the organization (all alike). Raises:
--   42501  the caller is not an owner, admin or coordinator of the organization
--   23514  the reason is invalid / the certificate is already revoked
CREATE FUNCTION app.revoke_certificate(p_org_id uuid, p_certificate_id uuid, p_reason text)
  RETURNS TABLE (certificate_id uuid, certificate_number text, revoked_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_reason text;
  v_certificate record;
  v_previous text;
  v_revoked_at timestamptz;
BEGIN
  IF p_org_id IS NULL OR p_certificate_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can revoke certificates'
      USING ERRCODE = '42501';
  END IF;

  v_reason := regexp_replace(COALESCE(p_reason, ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
  IF char_length(v_reason) < 5 OR char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'A revocation reason must be 5 to 500 characters' USING ERRCODE = '23514';
  END IF;
  IF v_reason ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'A revocation reason cannot contain line breaks or control characters'
      USING ERRCODE = '23514';
  END IF;

  -- The row lock serializes revocations of the same certificate (and waits for an expiry job
  -- batch that holds it FOR SHARE).
  SELECT c.id, c.certificate_number, c.status, c.expires_at, c.enrollment_id
    INTO v_certificate
    FROM public.certificates c
   WHERE c.organization_id = p_org_id AND c.id = p_certificate_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_certificate.status = 'revoked' THEN
    RAISE EXCEPTION 'This certificate has already been revoked' USING ERRCODE = '23514';
  END IF;
  v_previous := app.certificate_state(v_certificate.status, v_certificate.expires_at);

  -- certificates_guard stamps revoked_at and revoked_by_user_id.
  UPDATE public.certificates c
     SET status = 'revoked', revocation_reason = v_reason
   WHERE c.organization_id = p_org_id AND c.id = p_certificate_id
  RETURNING c.revoked_at INTO v_revoked_at;

  -- Never the verification code or the reason.
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'certificate.revoked', 'certificate',
          p_certificate_id::text,
          jsonb_build_object('certificateId', p_certificate_id,
                             'certificateNumber', v_certificate.certificate_number,
                             'enrollmentId', v_certificate.enrollment_id,
                             'revokedAt', v_revoked_at,
                             'previousState', v_previous));

  RETURN QUERY SELECT p_certificate_id, v_certificate.certificate_number::text, v_revoked_at;
END $$;

-- The revocation details of one enrollment's revoked certificates, for owner, admin and
-- coordinator only (anyone else: no rows). The reason is private to these roles.
CREATE FUNCTION app.certificate_revocations(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (certificate_id uuid, revoked_at timestamptz, revoked_by_name text,
                 revocation_reason text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT c.id, c.revoked_at, u.name, c.revocation_reason
          FROM public.certificates c
          LEFT JOIN public.users u ON u.id = c.revoked_by_user_id
         WHERE p_org_id = app.current_org_id()
           AND app.current_user_id() IS NOT NULL
           AND app.has_org_role(p_org_id,
                 ARRAY['owner', 'admin', 'coordinator']::public.member_role[])
           AND c.organization_id = p_org_id
           AND c.enrollment_id = p_enrollment_id
           AND c.status = 'revoked'
         ORDER BY c.revoked_at DESC, c.id $$;

REVOKE ALL ON FUNCTION app.revoke_certificate(uuid, uuid, text),
  app.certificate_revocations(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.revoke_certificate(uuid, uuid, text),
  app.certificate_revocations(uuid, uuid) TO credentialtrack_app;

RESET ROLE;
