CREATE TABLE "report_download_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "report_download_attempts" ADD CONSTRAINT "report_download_attempts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_download_attempts" ADD CONSTRAINT "report_download_attempts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "report_download_attempts_organization_idx" ON "report_download_attempts" USING btree ("organization_id","attempted_at");--> statement-breakpoint
CREATE INDEX "report_download_attempts_user_idx" ON "report_download_attempts" USING btree ("organization_id","user_id","attempted_at");--> statement-breakpoint
CREATE INDEX "report_download_attempts_user_fk_idx" ON "report_download_attempts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "report_download_attempts_time_idx" ON "report_download_attempts" USING btree ("attempted_at");--> statement-breakpoint
-- =====================================================================================
-- Stage 12.9: secure report downloads (docs/stage-12.9-design.md, approved 2026-12-07).
--
--   flow      T1 app.authorize_export_download: shared rate limit + FRESH authorization; records
--             refusals only and returns the storage key. The app then checks the file in
--             storage and signs a short-lived link OUTSIDE any transaction. T2
--             app.record_export_download_link: authorizes AGAIN and records
--             report.export_download_link_issued. The app returns the link only after T2
--             commits (fail closed: no link without its audit row).
--   rule      requester only (R2, unchanged): owners and admins cannot download other people's
--             exports. ONE internal function (app.report_export_download_reason) decides for T1
--             and T2, so they can never disagree. Reasons: not_requester | organization_inactive
--             | membership_inactive | role_not_permitted | expired | not_ready (+ not_found when
--             the export is not in the session's organization). There is no "revoked" export.
--   limits    shared by every app instance: 30 attempts per user and 300 per organization in any
--             10 minutes (exact sliding window, serialized per organization by a transaction
--             advisory lock). Every attempt that reaches T1 counts; refused-by-limit attempts do
--             not. Limited requests are audited at most once per user per window.
--   audit     report.export_download_link_issued {report, format, linkExpiresAt}
--             report.export_download_denied {reason}
--             report.export_download_rate_limited {limit: user | organization}
--             report.export_download_storage_unavailable {reason, report, format}
--             Never links, tokens, signatures, keys, file names, contents, names or emails.
--             (Rows named report.export_downloaded written before this migration mean "link
--             issued"; audit rows are never changed.)
--   old path  app.report_export_download (0036) records "downloaded" when it only issues a key:
--             the app role can no longer execute it (the function itself is unchanged).
--   access    report_download_attempts: forced RLS, NO app-role privileges; only these
--             functions touch it. Migrations 0000-0038 are unchanged.
-- =====================================================================================

-- ----------------------------------------------------------------------- privileges
REVOKE ALL ON public.report_download_attempts FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT, DELETE ON public.report_download_attempts TO credentialtrack_rls;

ALTER TABLE public.report_download_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_download_attempts FORCE ROW LEVEL SECURITY;
-- No policy for the app role: it can never see or change a row directly.
CREATE POLICY rls_helper_all ON public.report_download_attempts AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------------- helpers
-- Why may p_user_id NOT download this export now? NULL = allowed. Same rule and order as
-- app.report_export_download (0036), with its "permission_lost" split into three explicit
-- reasons. Internal: not callable by the app role.
CREATE FUNCTION app.report_export_download_reason(p_org_id uuid, p_user_id uuid,
                                                  p_export public.report_exports)
  RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_status public.membership_status;
BEGIN
  IF p_user_id IS NULL OR p_export.requested_by_user_id IS DISTINCT FROM p_user_id THEN
    RETURN 'not_requester';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.organizations o
                  WHERE o.id = p_org_id AND o.status = 'active') THEN
    RETURN 'organization_inactive';
  END IF;
  SELECT m.status INTO v_status FROM public.memberships m
   WHERE m.organization_id = p_org_id AND m.user_id = p_user_id;
  IF v_status IS DISTINCT FROM 'active' THEN
    RETURN 'membership_inactive';
  END IF;
  IF NOT app.report_export_requester_allowed(p_org_id, p_user_id, p_export.scope) THEN
    RETURN 'role_not_permitted';
  END IF;
  IF p_export.status = 'expired' OR (p_export.status = 'ready' AND p_export.expires_at <= now()) THEN
    RETURN 'expired';
  END IF;
  IF p_export.status <> 'ready' THEN
    RETURN 'not_ready';
  END IF;
  RETURN NULL;
END $$;

-- --------------------------------------------------------------- trusted functions
-- T1. ONE row for a caller with a session in p_org_id:
--   outcome 'rate_limited' + reason 'user' | 'organization'          (nothing else checked)
--   outcome 'denied'       + reason (see the header)                 (report.export_download_denied)
--   outcome 'allowed'      + the storage key, type, format, size, completion and expiry (NO audit:
--                            the link is recorded by T2)
-- NO rows without a session user or when p_org_id is not the session's organization.
CREATE FUNCTION app.authorize_export_download(p_org_id uuid, p_export_id uuid)
  RETURNS TABLE (outcome text, reason text, storage_key text,
                 report_type public.report_export_type, format public.report_export_format,
                 size_bytes integer, completed_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_user uuid := app.current_user_id();
  v public.report_exports;
  v_limit text;
  v_reason text;
BEGIN
  IF p_org_id IS NULL OR p_export_id IS NULL OR v_user IS NULL
     OR p_org_id IS DISTINCT FROM app.current_org_id() THEN
    RETURN;
  END IF;

  -- Shared rate limit, serialized per organization (simultaneous requests on any number of app
  -- instances cannot pass it).
  PERFORM pg_advisory_xact_lock(
            hashtextextended('credentialtrack.report_downloads:' || p_org_id::text, 0));
  DELETE FROM public.report_download_attempts a
   WHERE a.organization_id = p_org_id AND a.attempted_at <= now() - interval '10 minutes';
  IF (SELECT count(*) FROM public.report_download_attempts a
       WHERE a.organization_id = p_org_id AND a.user_id = v_user) >= 30 THEN
    v_limit := 'user';
  ELSIF (SELECT count(*) FROM public.report_download_attempts a
          WHERE a.organization_id = p_org_id) >= 300 THEN
    v_limit := 'organization';
  END IF;
  IF v_limit IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.audit_events e
                    WHERE e.organization_id = p_org_id
                      AND e.created_at > now() - interval '10 minutes'
                      AND e.actor_user_id = v_user
                      AND e.action = 'report.export_download_rate_limited') THEN
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      VALUES (p_org_id, v_user, 'report.export_download_rate_limited', 'report_export',
              p_export_id::text, jsonb_build_object('limit', v_limit));
    END IF;
    RETURN QUERY SELECT 'rate_limited'::text, v_limit, NULL::text,
                        NULL::public.report_export_type, NULL::public.report_export_format,
                        NULL::integer, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  INSERT INTO public.report_download_attempts (organization_id, user_id)
  VALUES (p_org_id, v_user);

  SELECT r.* INTO v FROM public.report_exports r
   WHERE r.organization_id = p_org_id AND r.id = p_export_id;
  IF NOT FOUND THEN
    v_reason := 'not_found';
  ELSE
    v_reason := app.report_export_download_reason(p_org_id, v_user, v);
  END IF;

  IF v_reason IS NOT NULL THEN
    -- In the CALLER's organization only; for not_found it says nothing about other tenants.
    INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                     target_id, details)
    VALUES (p_org_id, v_user, 'report.export_download_denied', 'report_export',
            p_export_id::text, jsonb_build_object('reason', v_reason));
    RETURN QUERY SELECT 'denied'::text, v_reason, NULL::text, NULL::public.report_export_type,
                        NULL::public.report_export_format, NULL::integer, NULL::timestamptz,
                        NULL::timestamptz;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'allowed'::text, NULL::text, v.storage_key, v.report_type, v.format,
                      v.size_bytes, v.completed_at, v.expires_at;
END $$;

-- T2. Authorizes AGAIN (the same rule) and records the issued link. true = recorded
-- (report.export_download_link_issued) - the app may now return the link; false = refused now
-- (report.export_download_denied) - the app discards the link. The link may not outlive the
-- export, nor last more than 5 minutes (+ 5 s clock allowance). Raises 22023 for a missing expiry.
CREATE FUNCTION app.record_export_download_link(p_org_id uuid, p_export_id uuid,
                                                p_link_expires_at timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v public.report_exports;
  v_reason text;
BEGIN
  IF p_link_expires_at IS NULL THEN
    RAISE EXCEPTION 'A link expiry is required' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_export_id IS NULL OR v_user IS NULL
     OR p_org_id IS DISTINCT FROM app.current_org_id() THEN
    RETURN false;
  END IF;
  SELECT r.* INTO v FROM public.report_exports r
   WHERE r.organization_id = p_org_id AND r.id = p_export_id;
  IF NOT FOUND THEN
    v_reason := 'not_found';
  ELSE
    v_reason := app.report_export_download_reason(p_org_id, v_user, v);
    IF v_reason IS NULL AND (p_link_expires_at > v.expires_at
                             OR p_link_expires_at > now() + interval '305 seconds'
                             OR p_link_expires_at <= now()) THEN
      v_reason := 'expired';
    END IF;
  END IF;

  IF v_reason IS NOT NULL THEN
    INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                     target_id, details)
    VALUES (p_org_id, v_user, 'report.export_download_denied', 'report_export',
            p_export_id::text, jsonb_build_object('reason', v_reason));
    RETURN false;
  END IF;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'report.export_download_link_issued', 'report_export',
          p_export_id::text,
          jsonb_build_object('report', v.report_type, 'format', v.format,
                             'linkExpiresAt', to_char(p_link_expires_at AT TIME ZONE 'UTC',
                                                      'YYYY-MM-DD"T"HH24:MI:SS"Z"')));
  RETURN true;
END $$;

-- A storage problem AFTER T1 allowed the caller: file_missing | file_mismatch | timeout | error |
-- link_failed. Only for the session user's OWN export in the session organization (true =
-- recorded; false = not theirs / not found - nothing recorded). Raises 22023 for another reason.
CREATE FUNCTION app.record_export_download_unavailable(p_org_id uuid, p_export_id uuid,
                                                       p_reason text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v record;
BEGIN
  IF p_reason IS NULL
     OR p_reason NOT IN ('file_missing', 'file_mismatch', 'timeout', 'error', 'link_failed') THEN
    RAISE EXCEPTION 'Unknown storage problem' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_export_id IS NULL OR v_user IS NULL
     OR p_org_id IS DISTINCT FROM app.current_org_id() THEN
    RETURN false;
  END IF;
  SELECT r.report_type, r.format INTO v FROM public.report_exports r
   WHERE r.organization_id = p_org_id AND r.id = p_export_id
     AND r.requested_by_user_id = v_user;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'report.export_download_storage_unavailable', 'report_export',
          p_export_id::text,
          jsonb_build_object('reason', p_reason, 'report', v.report_type, 'format', v.format));
  RETURN true;
END $$;

-- Clean-up (system; no session needed): removes download attempts older than the 10-minute
-- window, at most p_batch_size (1..10000). Returns how many were removed.
CREATE FUNCTION app.purge_report_download_attempts(p_batch_size integer)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 10000' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.report_download_attempts a
   WHERE a.id IN (SELECT x.id FROM public.report_download_attempts x
                   WHERE x.attempted_at <= now() - interval '10 minutes'
                   ORDER BY x.attempted_at
                   LIMIT p_batch_size);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION
  app.report_export_download_reason(uuid, uuid, public.report_exports),
  app.authorize_export_download(uuid, uuid),
  app.record_export_download_link(uuid, uuid, timestamptz),
  app.record_export_download_unavailable(uuid, uuid, text),
  app.purge_report_download_attempts(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.authorize_export_download(uuid, uuid),
  app.record_export_download_link(uuid, uuid, timestamptz),
  app.record_export_download_unavailable(uuid, uuid, text),
  app.purge_report_download_attempts(integer) TO credentialtrack_app;

-- The old single-step path (0036) records "downloaded" for an issued key: no longer callable.
REVOKE EXECUTE ON FUNCTION app.report_export_download(uuid, uuid) FROM credentialtrack_app;

RESET ROLE;
