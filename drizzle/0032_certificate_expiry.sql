CREATE TYPE "public"."certificate_expiry_flag" AS ENUM('expiring_90', 'expiring_60', 'expiring_30', 'expired');--> statement-breakpoint
CREATE TABLE "certificate_expiry_flags" (
	"certificate_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"flag" "certificate_expiry_flag" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"days_remaining" integer NOT NULL,
	"flagged_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certificate_expiry_flags_pkey" PRIMARY KEY("certificate_id","flag"),
	CONSTRAINT "certificate_expiry_flags_days" CHECK (("certificate_expiry_flags"."flag" = 'expired' AND "certificate_expiry_flags"."days_remaining" <= 0)
       OR ("certificate_expiry_flags"."flag" = 'expiring_30' AND "certificate_expiry_flags"."days_remaining" BETWEEN 1 AND 30)
       OR ("certificate_expiry_flags"."flag" = 'expiring_60' AND "certificate_expiry_flags"."days_remaining" BETWEEN 31 AND 60)
       OR ("certificate_expiry_flags"."flag" = 'expiring_90' AND "certificate_expiry_flags"."days_remaining" BETWEEN 61 AND 90))
);
--> statement-breakpoint
ALTER TABLE "certificate_expiry_flags" ADD CONSTRAINT "certificate_expiry_flags_certificate_fk" FOREIGN KEY ("organization_id","certificate_id") REFERENCES "public"."certificates"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "certificate_expiry_flags_organization_idx" ON "certificate_expiry_flags" USING btree ("organization_id","certificate_id");--> statement-breakpoint
-- =====================================================================================
-- Stage 11.8: certificate expiry tracking - security, the expiry calculation, the staff lists
-- and the idempotent flagging used by the scheduled job.
--
--   clock     the DATABASE clock (now(), the transaction start) is the only clock. Nothing a
--             browser or the job sends is used as "now".
--   days      All durations are EXACT 24-hour days measured between instants (timestamptz):
--             independent of time zones and daylight-saving changes.
--             days_remaining = ceil((expires_at - now) / 24h)  ->  1..n while not expired,
--             <= 0 once expired (0 = expired less than a day ago).
--   expired   at the instant expires_at <= now() (unchanged from 0030, app.certificate_state).
--             A certificate expiring at 10:00 UTC is valid at 09:59:59 and expired at 10:00:00.
--   window    "expiring soon" = valid, not yet expired, and expires_at <= now() + 90 days.
--             ONE window per certificate, the narrowest that applies (mutually exclusive):
--               30  0 < expires_at - now <= 30 days   (1..30 days remaining)
--               60  30 days < ...       <= 60 days    (31..60)
--               90  60 days < ...       <= 90 days    (61..90)
--             The staff lists "within 30/60/90 days" are cumulative FILTERS (within 60 includes
--             the 30-day ones); each row still shows its single window and its days remaining.
--   precedence revoked > expired > expiring soon > valid. Revoked is never valid or expiring;
--             no expiry date = never expires, never expiring soon.
--   stored    nothing about the state is stored: certificates.status keeps only valid|revoked
--             (0030) and expired/expiring are calculated. certificate_expiry_flags records which
--             thresholds the scheduled job has PROCESSED (once each), so repeated runs never
--             repeat a flag or its audit event. Flags are facts about a fixed instant
--             (expires_at never changes), so they cannot contradict it; they are never used to
--             decide the state, so they cannot become "stale" in a way that matters. A
--             certificate revoked after being flagged keeps its flags as history; it is never
--             flagged again.
--   lists     owner, admin, coordinator (certificates:issue - the same managers who issue and
--             download any certificate). Assessors: no (they keep their Stage 11.6 view of one
--             enrollment's certificates). Only the session's organization.
--   job       app.flag_certificate_expiry(batch) processes ALL organizations (each flag and audit
--             event belongs to the certificate's own organization) and returns only counts.
--             Executable by the application role (the Lambda connects as it - see the report);
--             it has no input except the batch size and can only record true facts.
-- Audit: certificate.expiring_soon (window 30/60/90) and certificate.expired - system events
-- (no actor), written in the same statement as the flag, at most once per certificate and flag.
-- Never the verification code.
-- =====================================================================================

-- ----------------------------------------------------------------------- privileges
REVOKE ALL ON public.certificate_expiry_flags FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT ON public.certificate_expiry_flags TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.certificate_expiry_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.certificate_expiry_flags FORCE ROW LEVEL SECURITY;
-- No policy for the app role: it can never see or change a row directly.
CREATE POLICY rls_helper_all ON public.certificate_expiry_flags AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------------- helpers
-- Whole days left (exact 24-hour days, rounded UP): NULL = never expires; <= 0 = expired.
CREATE FUNCTION app.certificate_days_remaining(p_expires_at timestamptz) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT CASE WHEN p_expires_at IS NULL THEN NULL
                    ELSE ceil((extract(epoch FROM p_expires_at) - extract(epoch FROM now()))
                              / 86400)::integer END $$;

-- The "expiring soon" window: 30 | 60 | 90, or NULL (revoked, no expiry, expired, or more than
-- 90 days away). Hours, not days, so the windows are exact durations in every time zone.
CREATE FUNCTION app.certificate_expiry_window(p_status public.certificate_status,
                                              p_expires_at timestamptz) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT CASE WHEN p_status IS DISTINCT FROM 'valid' OR p_expires_at IS NULL
                         OR p_expires_at <= now() THEN NULL
                    WHEN p_expires_at <= now() + interval '720 hours' THEN 30
                    WHEN p_expires_at <= now() + interval '1440 hours' THEN 60
                    WHEN p_expires_at <= now() + interval '2160 hours' THEN 90
                    ELSE NULL END $$;

-- --------------------------------------------------------------- trusted functions
-- Counts for the staff page. "within_N" are cumulative. One row; NO rows when the session's
-- organization/user is missing or different. Raises 42501 for roles other than owner, admin,
-- coordinator.
CREATE FUNCTION app.certificate_expiry_summary(p_org_id uuid)
  RETURNS TABLE (active integer, no_expiry integer, within_30 integer, within_60 integer,
                 within_90 integer, expired integer, revoked integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_now timestamptz := now();
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can view certificate expiry'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT (count(*) FILTER (WHERE c.status = 'valid'
                               AND (c.expires_at IS NULL OR c.expires_at > v_now)))::integer,
           (count(*) FILTER (WHERE c.status = 'valid' AND c.expires_at IS NULL))::integer,
           (count(*) FILTER (WHERE c.status = 'valid' AND c.expires_at > v_now
                               AND c.expires_at <= v_now + interval '720 hours'))::integer,
           (count(*) FILTER (WHERE c.status = 'valid' AND c.expires_at > v_now
                               AND c.expires_at <= v_now + interval '1440 hours'))::integer,
           (count(*) FILTER (WHERE c.status = 'valid' AND c.expires_at > v_now
                               AND c.expires_at <= v_now + interval '2160 hours'))::integer,
           (count(*) FILTER (WHERE c.status = 'valid' AND c.expires_at <= v_now))::integer,
           (count(*) FILTER (WHERE c.status = 'revoked'))::integer
      FROM public.certificates c
     WHERE c.organization_id = p_org_id;
END $$;

-- One page of the staff list. Filters: expiring_30 | expiring_60 | expiring_90 (cumulative,
-- soonest first), expired (most recently expired first), revoked (most recently revoked first),
-- no_expiry (newest first). total_count = all matching rows. Same access rules as the summary.
-- Never the verification code.
CREATE FUNCTION app.certificate_expiry_list(p_org_id uuid, p_filter text, p_limit integer,
                                            p_offset integer)
  RETURNS TABLE (certificate_id uuid, enrollment_id uuid, certificate_number text,
                 certificate_title text, holder_name text, program_name text,
                 issued_at timestamptz, expires_at timestamptz, revoked_at timestamptz,
                 state text, expiry_window integer, days_remaining integer, total_count integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := now();
  v_hours integer;
BEGIN
  IF p_filter IS NULL OR p_filter NOT IN ('expiring_30', 'expiring_60', 'expiring_90', 'expired',
                                          'revoked', 'no_expiry') THEN
    RAISE EXCEPTION 'Unknown certificate filter' USING ERRCODE = '22023';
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
    RAISE EXCEPTION 'Only coordinators, admins and owners can view certificate expiry'
      USING ERRCODE = '42501';
  END IF;
  v_hours := CASE p_filter WHEN 'expiring_30' THEN 720 WHEN 'expiring_60' THEN 1440
                           WHEN 'expiring_90' THEN 2160 END;

  RETURN QUERY
    SELECT c.id, c.enrollment_id, c.certificate_number, c.title, u.name, p.name::text, c.issued_at,
           c.expires_at, c.revoked_at, app.certificate_state(c.status, c.expires_at),
           app.certificate_expiry_window(c.status, c.expires_at),
           app.certificate_days_remaining(c.expires_at), (count(*) OVER ())::integer
      FROM public.certificates c
      JOIN public.users u ON u.id = c.learner_user_id
      JOIN public.programs p ON p.organization_id = c.organization_id AND p.id = c.program_id
     WHERE c.organization_id = p_org_id
       AND CASE
             WHEN v_hours IS NOT NULL THEN
               c.status = 'valid' AND c.expires_at > v_now
               AND c.expires_at <= v_now + make_interval(hours => v_hours)
             WHEN p_filter = 'expired' THEN c.status = 'valid' AND c.expires_at <= v_now
             WHEN p_filter = 'revoked' THEN c.status = 'revoked'
             ELSE c.status = 'valid' AND c.expires_at IS NULL
           END
     ORDER BY CASE WHEN v_hours IS NOT NULL THEN c.expires_at END ASC,
              CASE WHEN p_filter = 'expired' THEN c.expires_at END DESC,
              CASE WHEN p_filter = 'revoked' THEN c.revoked_at END DESC,
              c.issued_at DESC, c.id
     LIMIT p_limit OFFSET p_offset;
END $$;

-- The scheduled job's step: flag up to p_batch_size certificates that have crossed a threshold
-- not yet processed, across ALL organizations, soonest expiry first. For each: the CURRENT
-- (narrowest) threshold only - a certificate first seen 20 days before expiry gets expiring_30,
-- not 90 and 60 as well - and nothing if that or a later threshold is already flagged.
-- Idempotent: the primary key (certificate, flag) + ON CONFLICT DO NOTHING; the audit event is
-- written only for rows actually inserted (same statement). Rows being changed by another
-- transaction (e.g. a revocation) are skipped and picked up by the next run.
-- Returns counts only. flagged < p_batch_size means nothing is left for now.
CREATE FUNCTION app.flag_certificate_expiry(p_batch_size integer)
  RETURNS TABLE (flagged integer, expiring_90 integer, expiring_60 integer, expiring_30 integer,
                 expired integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := now();
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
    WITH candidates AS (
      SELECT c.organization_id, c.id, c.certificate_number, c.expires_at, b.flag
        FROM public.certificates c
       CROSS JOIN LATERAL (
         SELECT (CASE WHEN c.expires_at <= v_now THEN 'expired'
                      WHEN c.expires_at <= v_now + interval '720 hours' THEN 'expiring_30'
                      WHEN c.expires_at <= v_now + interval '1440 hours' THEN 'expiring_60'
                      ELSE 'expiring_90' END)::public.certificate_expiry_flag AS flag) b
       WHERE c.status = 'valid'
         AND c.expires_at IS NOT NULL
         AND c.expires_at <= v_now + interval '2160 hours'
         -- Enum order: expiring_90 < expiring_60 < expiring_30 < expired.
         AND NOT EXISTS (SELECT 1 FROM public.certificate_expiry_flags f
                          WHERE f.certificate_id = c.id AND f.flag >= b.flag)
       ORDER BY c.expires_at, c.id
       LIMIT p_batch_size
         FOR SHARE OF c SKIP LOCKED
    ),
    inserted AS (
      INSERT INTO public.certificate_expiry_flags (certificate_id, organization_id, flag,
                                                   expires_at, days_remaining, flagged_at)
      SELECT k.id, k.organization_id, k.flag, k.expires_at,
             app.certificate_days_remaining(k.expires_at), v_now
        FROM candidates k
      ON CONFLICT (certificate_id, flag) DO NOTHING
      RETURNING certificate_id, organization_id, flag, expires_at, days_remaining
    ),
    audited AS (
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      SELECT i.organization_id, NULL,
             CASE WHEN i.flag = 'expired' THEN 'certificate.expired'
                  ELSE 'certificate.expiring_soon' END,
             'certificate', i.certificate_id::text,
             jsonb_build_object('certificateId', i.certificate_id,
                                'certificateNumber', k.certificate_number,
                                'flag', i.flag, 'expiresAt', i.expires_at,
                                'daysRemaining', i.days_remaining)
        FROM inserted i
        JOIN candidates k ON k.id = i.certificate_id
      RETURNING 1
    )
    SELECT (count(*))::integer,
           (count(*) FILTER (WHERE i.flag = 'expiring_90'))::integer,
           (count(*) FILTER (WHERE i.flag = 'expiring_60'))::integer,
           (count(*) FILTER (WHERE i.flag = 'expiring_30'))::integer,
           (count(*) FILTER (WHERE i.flag = 'expired'))::integer
      FROM inserted i;
END $$;

REVOKE ALL ON FUNCTION app.certificate_days_remaining(timestamptz),
  app.certificate_expiry_window(public.certificate_status, timestamptz),
  app.certificate_expiry_summary(uuid),
  app.certificate_expiry_list(uuid, text, integer, integer),
  app.flag_certificate_expiry(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.certificate_days_remaining(timestamptz),
  app.certificate_expiry_window(public.certificate_status, timestamptz),
  app.certificate_expiry_summary(uuid),
  app.certificate_expiry_list(uuid, text, integer, integer),
  app.flag_certificate_expiry(integer) TO credentialtrack_app;

RESET ROLE;
