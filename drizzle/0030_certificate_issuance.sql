CREATE TYPE "public"."certificate_status" AS ENUM('valid', 'revoked');--> statement-breakpoint
CREATE TABLE "certificates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"learner_user_id" uuid NOT NULL,
	"program_id" uuid NOT NULL,
	"certificate_number" text NOT NULL,
	"verification_code" text NOT NULL,
	"title" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"status" "certificate_status" DEFAULT 'valid' NOT NULL,
	"requirements_snapshot" jsonb NOT NULL,
	"issued_by_user_id" uuid,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" uuid,
	"revocation_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certificates_number_key" UNIQUE("certificate_number"),
	CONSTRAINT "certificates_verification_code_key" UNIQUE("verification_code"),
	CONSTRAINT "certificates_number_format" CHECK ("certificates"."certificate_number" ~ '^CT-[0-9]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$'),
	CONSTRAINT "certificates_code_format" CHECK ("certificates"."verification_code" ~ '^[0-9A-F]{4}(-[0-9A-F]{4}){5}$'),
	CONSTRAINT "certificates_title_length" CHECK (char_length("certificates"."title") BETWEEN 1 AND 200),
	CONSTRAINT "certificates_expiry_after_issue" CHECK ("certificates"."expires_at" IS NULL OR "certificates"."expires_at" > "certificates"."issued_at"),
	CONSTRAINT "certificates_snapshot_object" CHECK (jsonb_typeof("certificates"."requirements_snapshot") = 'object'),
	CONSTRAINT "certificates_revocation" CHECK (("certificates"."status" = 'valid' AND "certificates"."revoked_at" IS NULL AND "certificates"."revoked_by_user_id" IS NULL
            AND "certificates"."revocation_reason" IS NULL)
       OR ("certificates"."status" = 'revoked' AND "certificates"."revoked_at" IS NOT NULL
            AND "certificates"."revocation_reason" ~ '[^[:space:]]' AND char_length("certificates"."revocation_reason") <= 1000))
);
--> statement-breakpoint
ALTER TABLE "certificates" ADD CONSTRAINT "certificates_issued_by_user_id_users_id_fk" FOREIGN KEY ("issued_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certificates" ADD CONSTRAINT "certificates_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certificates" ADD CONSTRAINT "certificates_enrollment_fk" FOREIGN KEY ("organization_id","enrollment_id","learner_user_id") REFERENCES "public"."enrollments"("organization_id","id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certificates" ADD CONSTRAINT "certificates_program_fk" FOREIGN KEY ("organization_id","program_id") REFERENCES "public"."programs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "certificates_one_valid_key" ON "certificates" USING btree ("organization_id","enrollment_id") WHERE "certificates"."status" = 'valid';--> statement-breakpoint
CREATE INDEX "certificates_enrollment_idx" ON "certificates" USING btree ("organization_id","enrollment_id","learner_user_id");--> statement-breakpoint
CREATE INDEX "certificates_program_idx" ON "certificates" USING btree ("organization_id","program_id");--> statement-breakpoint
CREATE INDEX "certificates_status_expiry_idx" ON "certificates" USING btree ("organization_id","status","expires_at");--> statement-breakpoint
-- =====================================================================================
-- Stage 11.6: certificate issuance - security and the trusted issuing function, in the SAME
-- migration as the table.
--
--   issue    owner, admin, coordinator (certificates:issue) - ONLY through
--            app.issue_certificate(org, enrollment). The app role has no INSERT/UPDATE/DELETE.
--   decide   app.evaluate_eligibility (0029) is called INSIDE the issuing transaction, after the
--            locks below; nothing the caller sends can make an enrollment eligible.
--   one      at most one VALID certificate per enrollment (certificates_one_valid_key, partial
--            unique index) - also the final protection against two simultaneous issuances.
--   status   'valid' | 'revoked' (stored). "Expired" is NOT stored: a valid certificate whose
--            expires_at <= now() is expired (app.certificate_state). Revoked always wins.
--   expiry   issued_at = the issuing transaction's now() (database clock, the same instant
--            app.evaluate_eligibility measures duration against). expires_at = issued_at plus
--            the program's certificate_validity_months in CALENDAR months, computed in UTC;
--            a day that does not exist in the target month is clamped to that month's last day
--            (31 Jan + 1 month = 28/29 Feb). NULL validity = never expires.
--   number   CT-YYYY-XXXX-XXXX: issue year (UTC) + 8 random Crockford base-32 characters.
--   code     24 upper-case hex characters (96 random bits) in groups of 4. Both come from
--            gen_random_uuid() (PostgreSQL core, cryptographically strong pg_strong_random):
--            only the 12 fully random bytes of a version-4 UUID are used (bytes 7 and 9 carry
--            version/variant bits and are skipped). No ids, dates (except the number's year) or
--            personal data. Uniqueness is enforced by unique constraints; a collision retries.
--   snapshot requirements_snapshot = the evaluate_eligibility rows at issuance (immutable).
--   immutable the guard refuses every change except valid -> revoked (by a later stage's
--            trusted function); revoked certificates never change again.
--   view     staff of the organization and the learner of the enrollment (RLS). The
--            verification code and the revocation reason are NOT readable by the app role at
--            all (column privileges); who may see the code is decided with public verification
--            in a later stage. app.issue_certificate does not return it either.
--
-- Lock order inside app.issue_certificate (READ COMMITTED only):
--   1. programs row             FOR NO KEY UPDATE  - certificate settings, requirement inserts
--                                                   (their guard takes the program FOR SHARE)
--                                                   and the requirement service (FOR UPDATE)
--                                                   wait
--   2. enrollments row          FOR NO KEY UPDATE  - withdraw/complete, completion record/revoke,
--                                                   attempt recording, a second issuance wait
--   3. active requirement rows  FOR SHARE          - editing/archiving a requirement waits
--   4. approved hour entries    FOR SHARE          - revoking/recategorising an approval waits
--   5. passing attempts         FOR SHARE          - voiding waits
-- then app.evaluate_eligibility runs as a NEW statement (fresh snapshot: it sees every change
-- committed before the locks were granted). Changes that can only ADD eligibility (approving a
-- submitted hour entry) are not blocked: they cannot make an issued certificate wrong.
-- Audit: certificate.issued (ids and the number only - never the verification code).
-- =====================================================================================

-- ----------------------------------------------------------------------- privileges
REVOKE ALL ON public.certificates FROM PUBLIC, credentialtrack_app;
-- Every column EXCEPT verification_code and revocation_reason.
GRANT SELECT (id, organization_id, enrollment_id, learner_user_id, program_id, certificate_number,
              title, issued_at, expires_at, status, requirements_snapshot, issued_by_user_id,
              revoked_at, revoked_by_user_id, created_at)
  ON public.certificates TO credentialtrack_app;

GRANT SELECT, INSERT ON public.certificates TO credentialtrack_rls;
GRANT UPDATE (status, revoked_at, revoked_by_user_id, revocation_reason)
  ON public.certificates TO credentialtrack_rls;
-- Row locks need an UPDATE privilege on some column. The helper role never updates these rows;
-- the grants only let app.issue_certificate lock them (same pattern as enrollments, 0015).
GRANT UPDATE (status) ON public.programs, public.credential_requirements TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.certificates FORCE ROW LEVEL SECURITY;

CREATE POLICY certificates_select ON public.certificates FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND (app.has_org_role(organization_id,
                ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
              OR (learner_user_id = app.current_user_id()
                  AND app.learner_can_view_hours(organization_id, enrollment_id))));
CREATE POLICY rls_helper_all ON public.certificates AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------------- helpers
-- Calendar-month expiry in UTC; NULL months = never expires. Month end is clamped by PostgreSQL's
-- timestamp + interval arithmetic (2026-01-31 + 1 month = 2026-02-28).
CREATE FUNCTION app.certificate_expiry(p_issued_at timestamptz, p_months integer)
  RETURNS timestamptz
  LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT CASE WHEN p_months IS NULL THEN NULL
                    ELSE ((p_issued_at AT TIME ZONE 'UTC') + make_interval(months => p_months))
                         AT TIME ZONE 'UTC' END $$;

-- What a certificate IS right now: revoked > expired > valid (expired is derived, never stored).
CREATE FUNCTION app.certificate_state(p_status public.certificate_status, p_expires_at timestamptz)
  RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT CASE WHEN p_status = 'revoked' THEN 'revoked'
                    WHEN p_expires_at IS NOT NULL AND p_expires_at <= now() THEN 'expired'
                    ELSE 'valid' END $$;

-- 12 cryptographically random bytes: the fully random bytes of a version-4 UUID
-- (gen_random_uuid uses pg_strong_random). Bytes 7 (version) and 9 (variant) are skipped.
CREATE FUNCTION app.certificate_random_bytes() RETURNS bytea
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v bytea := uuid_send(gen_random_uuid());
BEGIN
  RETURN substring(v FROM 1 FOR 6) || substring(v FROM 11 FOR 6);
END $$;

-- CT-YYYY-XXXX-XXXX (Crockford base 32: no I, L, O, U). 256 is a multiple of 32, so
-- byte & 31 is uniform. 40 random bits; uniqueness is the unique constraint's job.
CREATE FUNCTION app.new_certificate_number(p_issued_at timestamptz) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  c_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_bytes bytea := app.certificate_random_bytes();
  v_chars text := '';
BEGIN
  FOR i IN 0..7 LOOP
    v_chars := v_chars || substr(c_alphabet, (get_byte(v_bytes, i) & 31) + 1, 1);
  END LOOP;
  RETURN 'CT-' || to_char(p_issued_at AT TIME ZONE 'UTC', 'YYYY') || '-'
         || substr(v_chars, 1, 4) || '-' || substr(v_chars, 5, 4);
END $$;

-- 96 random bits as XXXX-XXXX-XXXX-XXXX-XXXX-XXXX (upper-case hex).
CREATE FUNCTION app.new_certificate_code() RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_hex text := upper(encode(app.certificate_random_bytes(), 'hex'));
BEGIN
  RETURN concat_ws('-', substr(v_hex, 1, 4), substr(v_hex, 5, 4), substr(v_hex, 9, 4),
                   substr(v_hex, 13, 4), substr(v_hex, 17, 4), substr(v_hex, 21, 4));
END $$;

-- -------------------------------------------------------------------- guard trigger
-- INSERT: only a new, valid, unrevoked certificate; the database stamps created_at and the
-- issuer. UPDATE: the ONLY change ever allowed is valid -> revoked with a reason; everything
-- else (number, code, dates, snapshot, ...) is frozen. Revoked certificates never change.
CREATE FUNCTION app.certificates_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  c_revocation constant text[] := ARRAY['status', 'revoked_at', 'revoked_by_user_id',
                                        'revocation_reason'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'valid' OR NEW.revoked_at IS NOT NULL OR NEW.revoked_by_user_id IS NOT NULL
       OR NEW.revocation_reason IS NOT NULL THEN
      RAISE EXCEPTION 'A new certificate must be valid' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := now();
    NEW.issued_by_user_id := app.current_user_id();
    RETURN NEW;
  END IF;

  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'Revoked certificates cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM 'revoked'
     OR (to_jsonb(NEW) - c_revocation) IS DISTINCT FROM (to_jsonb(OLD) - c_revocation) THEN
    RAISE EXCEPTION 'Issued certificates cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.revocation_reason IS NULL OR NEW.revocation_reason !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'A reason is required to revoke a certificate' USING ERRCODE = '23514';
  END IF;
  NEW.revoked_at := now();
  NEW.revoked_by_user_id := app.current_user_id();
  RETURN NEW;
END $$;

-- --------------------------------------------------------------- trusted functions
-- Issue the certificate of one enrollment. Returns ONE row (safe fields, no verification code),
-- or NO rows when the session's organization/user is missing or the enrollment is not in the
-- organization. Raises:
--   42501  the caller is not an owner, admin or coordinator of the organization
--   23514  withdrawn / no requirements / requirements not met / eligibility not confirmed
--   23505  certificates_one_valid_key: the enrollment already has a valid certificate
--   0A000  not a READ COMMITTED transaction (the lock-then-recheck design needs fresh
--          statement snapshots)
-- Audit: certificate.issued, in the same transaction (if it fails, nothing is issued).
CREATE FUNCTION app.issue_certificate(p_org_id uuid, p_enrollment_id uuid)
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
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can issue certificates'
      USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Certificates must be issued in a read committed transaction'
      USING ERRCODE = '0A000';
  END IF;

  -- The program (enrollments.cohort_id and cohorts.program_id never change: no lock needed).
  SELECT k.program_id INTO v_program_id
    FROM public.enrollments e
    JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- 1. Program: certificate settings and the requirement list are frozen until we commit.
  SELECT p.certificate_title, p.certificate_validity_months INTO v_program
    FROM public.programs p
   WHERE p.organization_id = p_org_id AND p.id = v_program_id
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Eligibility could not be confirmed' USING ERRCODE = '23514';
  END IF;
  -- 2. Enrollment: status, completions, attempts and a second issuance wait for us.
  SELECT e.user_id, e.status INTO v_enrollment
    FROM public.enrollments e
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- 3-5. Everything that could REDUCE eligibility.
  PERFORM 1 FROM public.credential_requirements r
   WHERE r.organization_id = p_org_id AND r.program_id = v_program_id AND r.status = 'active'
   ORDER BY r.id
     FOR SHARE;
  PERFORM 1 FROM public.hour_entries h
   WHERE h.organization_id = p_org_id AND h.enrollment_id = p_enrollment_id
     AND h.status = 'approved'
   ORDER BY h.id
     FOR SHARE;
  PERFORM 1 FROM public.assessment_attempts t
   WHERE t.organization_id = p_org_id AND t.enrollment_id = p_enrollment_id
     AND t.status = 'recorded' AND t.passed
   ORDER BY t.id
     FOR SHARE;

  -- Duplicate (checked under the enrollment lock; the partial unique index is the backstop).
  IF EXISTS (SELECT 1 FROM public.certificates c
              WHERE c.organization_id = p_org_id AND c.enrollment_id = p_enrollment_id
                AND c.status = 'valid') THEN
    RAISE EXCEPTION 'This enrollment already has a valid certificate'
      USING ERRCODE = '23505', CONSTRAINT = 'certificates_one_valid_key';
  END IF;

  -- 6. THE decision: the Stage 11.5 engine, as a new statement after the locks.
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
  -- Anything but a clean, unanimous "eligible" for the enrollment we locked: refuse.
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

  -- 7. Write. A (vanishingly unlikely) number/code collision retries with fresh random values;
  --    any other unique violation (certificates_one_valid_key) is re-raised.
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

  -- Never the verification code.
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'certificate.issued', 'certificate', v_id::text,
          jsonb_build_object('certificateId', v_id, 'certificateNumber', v_number,
                             'enrollmentId', p_enrollment_id, 'programId', v_program_id,
                             'learnerUserId', v_enrollment.user_id,
                             'expiresAt', v_expires,
                             'requirementCount', v_items));

  RETURN QUERY SELECT v_id, v_number, v_program.certificate_title::text, v_issued, v_expires;
END $$;

REVOKE ALL ON FUNCTION app.certificate_expiry(timestamptz, integer),
  app.certificate_state(public.certificate_status, timestamptz),
  app.certificate_random_bytes(), app.new_certificate_number(timestamptz),
  app.new_certificate_code(), app.certificates_guard(),
  app.issue_certificate(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.certificate_state(public.certificate_status, timestamptz),
  app.issue_certificate(uuid, uuid) TO credentialtrack_app;
-- The owner role attaches the trigger below.
GRANT EXECUTE ON FUNCTION app.certificates_guard() TO credentialtrack_owner;

RESET ROLE;

-- ------------------------------------------------------------------------- triggers
CREATE TRIGGER certificates_guard BEFORE INSERT OR UPDATE ON public.certificates
  FOR EACH ROW EXECUTE FUNCTION app.certificates_guard();
