CREATE TYPE "public"."report_export_format" AS ENUM('csv', 'pdf', 'zip');--> statement-breakpoint
CREATE TYPE "public"."report_export_scope" AS ENUM('organization', 'own');--> statement-breakpoint
CREATE TYPE "public"."report_export_status" AS ENUM('queued', 'running', 'ready', 'failed', 'expired');--> statement-breakpoint
CREATE TYPE "public"."report_export_type" AS ENUM('completion', 'cohorts', 'learners', 'hours_summary', 'hours_entries', 'certificates', 'my_report', 'evidence_pack');--> statement-breakpoint
CREATE TABLE "report_exports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"requested_by_user_id" uuid,
	"scope" "report_export_scope" NOT NULL,
	"report_type" "report_export_type" NOT NULL,
	"format" "report_export_format" NOT NULL,
	"enrollment_id" uuid,
	"parameters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"request_hash" text NOT NULL,
	"status" "report_export_status" DEFAULT 'queued' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"max_attempts" smallint DEFAULT 3 NOT NULL,
	"claim_token" uuid,
	"claimed_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"failure_code" text,
	"row_count" integer,
	"size_bytes" integer,
	"sha256" text,
	"storage_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"file_deleted_at" timestamp with time zone,
	CONSTRAINT "report_exports_storage_key_key" UNIQUE("storage_key"),
	CONSTRAINT "report_exports_type_scope" CHECK (("report_exports"."report_type" IN ('completion', 'cohorts', 'learners', 'hours_summary', 'hours_entries', 'certificates') AND "report_exports"."scope" = 'organization')
       OR ("report_exports"."report_type" = 'my_report' AND "report_exports"."scope" = 'own')
       OR "report_exports"."report_type" = 'evidence_pack'),
	CONSTRAINT "report_exports_format" CHECK (("report_exports"."format" = 'zip') = ("report_exports"."report_type" = 'evidence_pack')),
	CONSTRAINT "report_exports_enrollment" CHECK (("report_exports"."enrollment_id" IS NOT NULL) = ("report_exports"."report_type" = 'evidence_pack')),
	CONSTRAINT "report_exports_parameters" CHECK (jsonb_typeof("report_exports"."parameters") = 'object' AND pg_column_size("report_exports"."parameters") <= 2048),
	CONSTRAINT "report_exports_request_hash" CHECK ("report_exports"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "report_exports_attempts" CHECK ("report_exports"."max_attempts" BETWEEN 1 AND 3 AND "report_exports"."attempts" BETWEEN 0 AND "report_exports"."max_attempts"),
	CONSTRAINT "report_exports_failure_code" CHECK ("report_exports"."failure_code" IS NULL OR "report_exports"."failure_code" IN ('too_many_rows', 'too_large', 'permission_lost', 'storage_unavailable', 'database_unavailable', 'storage_limit', 'timeout', 'unsupported', 'stale', 'internal')),
	CONSTRAINT "report_exports_file" CHECK (("report_exports"."row_count" IS NULL OR "report_exports"."row_count" BETWEEN 0 AND 100000)
       AND ("report_exports"."size_bytes" IS NULL OR "report_exports"."size_bytes" BETWEEN 1 AND 26214400)
       AND ("report_exports"."sha256" IS NULL OR "report_exports"."sha256" ~ '^[0-9a-f]{64}$')
       AND ("report_exports"."storage_key" IS NULL
            OR ("report_exports"."storage_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
                AND split_part("report_exports"."storage_key", '/', 1) = "report_exports"."organization_id"::text))),
	CONSTRAINT "report_exports_lifecycle" CHECK (("report_exports"."status" = 'queued'
            AND "report_exports"."claim_token" IS NULL AND "report_exports"."claimed_at" IS NULL AND "report_exports"."completed_at" IS NULL
            AND "report_exports"."expires_at" IS NULL AND "report_exports"."failure_code" IS NULL AND "report_exports"."storage_key" IS NULL
            AND "report_exports"."row_count" IS NULL AND "report_exports"."size_bytes" IS NULL AND "report_exports"."sha256" IS NULL
            AND "report_exports"."file_deleted_at" IS NULL
            AND ("report_exports"."attempts" = 0) = ("report_exports"."started_at" IS NULL)
            AND ("report_exports"."next_attempt_at" IS NULL OR "report_exports"."attempts" > 0))
       OR ("report_exports"."status" = 'running'
            AND "report_exports"."claim_token" IS NOT NULL AND "report_exports"."claimed_at" IS NOT NULL
            AND "report_exports"."started_at" IS NOT NULL AND "report_exports"."attempts" >= 1 AND "report_exports"."next_attempt_at" IS NULL
            AND "report_exports"."completed_at" IS NULL AND "report_exports"."expires_at" IS NULL AND "report_exports"."failure_code" IS NULL
            AND "report_exports"."storage_key" IS NULL AND "report_exports"."row_count" IS NULL AND "report_exports"."size_bytes" IS NULL
            AND "report_exports"."sha256" IS NULL AND "report_exports"."file_deleted_at" IS NULL)
       OR ("report_exports"."status" IN ('ready', 'expired')
            AND "report_exports"."claim_token" IS NULL AND "report_exports"."next_attempt_at" IS NULL AND "report_exports"."failure_code" IS NULL
            AND "report_exports"."started_at" IS NOT NULL AND "report_exports"."completed_at" IS NOT NULL
            AND "report_exports"."expires_at" = "report_exports"."completed_at" + interval '7 days'
            AND "report_exports"."storage_key" IS NOT NULL AND "report_exports"."row_count" IS NOT NULL
            AND "report_exports"."size_bytes" IS NOT NULL AND "report_exports"."sha256" IS NOT NULL
            AND ("report_exports"."status" = 'expired' OR "report_exports"."file_deleted_at" IS NULL))
       OR ("report_exports"."status" = 'failed'
            AND "report_exports"."failure_code" IS NOT NULL AND "report_exports"."completed_at" IS NOT NULL
            AND "report_exports"."claim_token" IS NULL AND "report_exports"."next_attempt_at" IS NULL AND "report_exports"."expires_at" IS NULL
            AND "report_exports"."storage_key" IS NULL AND "report_exports"."row_count" IS NULL AND "report_exports"."size_bytes" IS NULL
            AND "report_exports"."sha256" IS NULL AND "report_exports"."file_deleted_at" IS NULL))
);
--> statement-breakpoint
-- (Moved before the foreign keys: report_exports_enrollment_fk needs this unique constraint.)
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_organization_id_id_key" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_enrollment_fk" FOREIGN KEY ("organization_id","enrollment_id") REFERENCES "public"."enrollments"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "report_exports_active_request_key" ON "report_exports" USING btree ("request_hash") WHERE "report_exports"."status" IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "report_exports_organization_requester_idx" ON "report_exports" USING btree ("organization_id","requested_by_user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "report_exports_status_created_idx" ON "report_exports" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "report_exports_status_expires_idx" ON "report_exports" USING btree ("status","expires_at");--> statement-breakpoint-- =====================================================================================
-- Stage 12.6: report exports - security, the lifecycle guard and the trusted functions of the
-- single export pipeline (design §11, §13, §14, §19, §22), in the SAME migration as the table.
--
--   access    the app role has NO privileges on report_exports (forced RLS, no policy for it).
--             Everything goes through the functions below; report_exports_guard enforces the
--             lifecycle for EVERY role (also the helper role and the table owner).
--   lifecycle queued -> running -> ready -> expired
--             queued/running -> failed                 (final; a safe code, never a message)
--             running -> queued                        (retry; only storage_unavailable /
--                                                       database_unavailable; 1 min, then 5 min)
--             running -> running                       (a stale claim taken over by a new worker)
--             expired -> expired                       (only to record the file's deletion)
--             failed and expired are final; ready is never rebuilt.
--   attempts  max_attempts = 3 (claims count attempts). A claim not finished within 10 minutes
--             (the lease) may be taken over; after the 3rd attempt it fails as "stale".
--   claim     app.claim_report_export: FOR UPDATE SKIP LOCKED on the oldest due job of the types
--             the worker can build - two workers never get the same job. Each claim gets a NEW
--             random claim_token; complete/fail require the CURRENT token AND an unexpired lease,
--             so a stale worker's late result changes nothing.
--   requester the export belongs to its requester. The worker builds it AS the requester (their
--             CURRENT role is checked at claim time; lost -> failed permission_lost). Only the
--             requester can download it (R2); owners and admins see organization metadata only.
--   limits    per organization, serialized by a transaction-level advisory lock (simultaneous
--             requests cannot bypass them): active (queued + running) jobs <= 2 per user and
--             <= 5 per organization (refused at request time); stored files (ready or expired,
--             file not deleted yet) <= 500 MB (refused at request time when already full, and
--             checked again atomically when a file is recorded - over the limit -> failed
--             storage_limit, nothing stored). Duplicate identical active requests return the
--             existing export (unique partial index on request_hash as the backstop).
--   retention expires_at = completed_at + 7 days; downloads are refused from that instant even
--             before clean-up runs. app.expire_report_exports marks due rows expired (and fails
--             queued jobs older than 24 hours as "stale"), then returns expired files still to be
--             deleted; app.confirm_export_deleted records each deletion. Rows are never deleted.
--   key       storage_key = "<organization id>/<random uuid v4>", generated here when a file is
--             recorded; returned only to the worker that writes it, the requester's download and
--             the clean-up. Never in a list, an audit event or a log.
--   worker    the worker functions run as the application role (as the Stage 11.8 expiry job;
--             a dedicated job role is the open decision D5).
-- Audit (target_type 'report_export'; never keys, file names, filter text, rows or messages):
--   report.export_requested  requester  report, format, scope, filters (ids/enums/dates of known
--                                        fields; anything else only as "<name>Filter": true)
--   report.export_started    requester  attempt
--   report.export_completed  requester  report, format, rows, bytes
--   report.export_failed     requester  code, attempt
--   report.export_downloaded / report.export_download_denied (caller: report, format / reason)
--   report.export_expired, report.export_deleted (system, no actor)
-- Error codes: 42501 role; 22023 invalid input; 53400 limit (DETAIL user_limit |
-- organization_limit | storage_limit).
-- =====================================================================================

-- ----------------------------------------------------------------------- privileges
REVOKE ALL ON public.report_exports FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT, UPDATE ON public.report_exports TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.report_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_exports FORCE ROW LEVEL SECURITY;
-- No policy for the app role: it can never see or change a row directly.
CREATE POLICY rls_helper_all ON public.report_exports AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------------- helpers
-- Does this user CURRENTLY have the role an export of this scope needs (active membership,
-- active organization)? organization: owner/admin/coordinator (reports:view); own: learner
-- (records:view-own). Not callable by the app role.
CREATE FUNCTION app.report_export_requester_allowed(p_org_id uuid, p_user_id uuid,
                                                    p_scope public.report_export_scope)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT p_user_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.memberships m
            JOIN public.organizations o ON o.id = m.organization_id
           WHERE m.organization_id = p_org_id
             AND m.user_id = p_user_id
             AND m.status = 'active'
             AND o.status = 'active'
             AND CASE p_scope WHEN 'organization'
                   THEN m.role IN ('owner', 'admin', 'coordinator')
                   ELSE m.role = 'learner' END) $$;

-- The filters as they may appear in an audit event: ids, enum values, dates and numbers of the
-- known filter fields; anything else (learner/number search text, unknown fields) only as
-- "<name>Filter": true.
CREATE FUNCTION app.report_export_safe_filters(p_parameters jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT COALESCE(jsonb_object_agg(
           CASE WHEN f.safe THEN f.key ELSE f.key || 'Filter' END,
           CASE WHEN f.safe THEN f.value ELSE 'true'::jsonb END), '{}'::jsonb)
          FROM (SELECT x.key, x.value,
                       x.key IN ('program', 'cohort', 'cohortStatus', 'enrollmentStatus',
                                 'assessmentStatus', 'eligibility', 'certificateStatus',
                                 'category', 'status', 'sort', 'view', 'submittedFrom',
                                 'submittedTo', 'approvedFrom', 'approvedTo', 'issuedFrom',
                                 'issuedTo', 'expiresFrom', 'expiresTo')
                       AND (jsonb_typeof(x.value) IN ('number', 'boolean')
                            OR (jsonb_typeof(x.value) = 'string'
                                AND (x.value #>> '{}') ~ '^([a-z][a-z0-9_]{0,39}|[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'))
                         AS safe
                  FROM jsonb_each(p_parameters) x) f $$;

-- The organization's export lock (limits and storage accounting are decided under it).
CREATE FUNCTION app.lock_report_exports(p_org_id uuid) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT pg_advisory_xact_lock(
                 hashtextextended('credentialtrack.report_exports:' || p_org_id::text, 0)) $$;

-- Bytes of files currently stored for the organization (ready, or expired but not deleted yet).
CREATE FUNCTION app.report_export_storage_used(p_org_id uuid) RETURNS bigint
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT COALESCE(sum(r.size_bytes), 0)::bigint
          FROM public.report_exports r
         WHERE r.organization_id = p_org_id
           AND r.status IN ('ready', 'expired')
           AND r.file_deleted_at IS NULL $$;

-- Final failure (with its audit event). The caller holds the row lock.
CREATE FUNCTION app.report_export_mark_failed(p_export_id uuid, p_code text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v record;
BEGIN
  UPDATE public.report_exports r
     SET status = 'failed', failure_code = p_code, completed_at = now(), claim_token = NULL,
         next_attempt_at = NULL
   WHERE r.id = p_export_id
  RETURNING r.organization_id, r.requested_by_user_id, r.attempts INTO v;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (v.organization_id, v.requested_by_user_id, 'report.export_failed', 'report_export',
          p_export_id::text, jsonb_build_object('code', p_code, 'attempt', v.attempts));
END $$;

-- -------------------------------------------------------------------- guard trigger
-- INSERT: only a new queued export of the session's user and organization (fixtures by a
-- privileged session excepted). UPDATE: only the lifecycle transitions listed at the top; the
-- request itself (who, what, filters, hash, organization, created_at) never changes, except that
-- a deleted user's id becomes NULL (ON DELETE SET NULL).
CREATE FUNCTION app.report_exports_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  c_request constant text[] := ARRAY['id', 'organization_id', 'scope', 'report_type', 'format',
                                     'enrollment_id', 'parameters', 'request_hash', 'created_at',
                                     'max_attempts'];
  v_old text;
  v_new text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued' OR NEW.attempts <> 0 OR NEW.started_at IS NOT NULL THEN
      RAISE EXCEPTION 'A new export must be queued' USING ERRCODE = '23514';
    END IF;
    IF NOT app.is_privileged_session()
       AND (NEW.organization_id IS DISTINCT FROM app.current_org_id()
            OR NEW.requested_by_user_id IS DISTINCT FROM app.current_user_id()) THEN
      RAISE EXCEPTION 'An export belongs to the requesting user' USING ERRCODE = '42501';
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  -- ON DELETE SET NULL of the requester: nothing else may change with it.
  IF NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id THEN
    IF NEW.requested_by_user_id IS NOT NULL
       OR (to_jsonb(NEW) - 'requested_by_user_id') IS DISTINCT FROM
          (to_jsonb(OLD) - 'requested_by_user_id') THEN
      RAISE EXCEPTION 'The requester of an export cannot be changed' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (SELECT jsonb_object_agg(k, to_jsonb(NEW) -> k) FROM unnest(c_request) k)
     IS DISTINCT FROM (SELECT jsonb_object_agg(k, to_jsonb(OLD) -> k) FROM unnest(c_request) k) THEN
    RAISE EXCEPTION 'The request of an export cannot be changed' USING ERRCODE = '23514';
  END IF;

  v_old := OLD.status::text;
  v_new := NEW.status::text;
  IF NOT (
       (v_old = 'queued' AND v_new = 'running' AND NEW.attempts = OLD.attempts + 1
          AND NEW.claim_token IS NOT NULL)
    OR (v_old = 'running' AND v_new = 'running' AND NEW.attempts = OLD.attempts + 1
          AND NEW.claim_token IS DISTINCT FROM OLD.claim_token)
    OR (v_old = 'running' AND v_new = 'queued' AND NEW.attempts = OLD.attempts
          AND NEW.attempts < NEW.max_attempts)
    OR (v_old = 'running' AND v_new IN ('ready', 'failed') AND NEW.attempts = OLD.attempts)
    OR (v_old = 'queued' AND v_new = 'failed' AND NEW.attempts = OLD.attempts)
    OR (v_old = 'ready' AND v_new = 'expired'
          AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status'))
    OR (v_old = 'expired' AND v_new = 'expired' AND OLD.file_deleted_at IS NULL
          AND NEW.file_deleted_at IS NOT NULL
          AND (to_jsonb(NEW) - 'file_deleted_at') = (to_jsonb(OLD) - 'file_deleted_at'))
  ) THEN
    RAISE EXCEPTION 'Export status cannot change from % to %', v_old, v_new
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- --------------------------------------------------------------- trusted functions
-- Request an export (requester = the session user, organization = the session organization).
-- Returns ONE row: the new queued export (created = true) or the identical active one
-- (created = false). NO rows when the session's organization/user is missing or different, or an
-- evidence pack's enrollment is not in the organization (or not the learner's own). Raises 42501
-- (role), 22023 (input), 53400 (limit; DETAIL user_limit | organization_limit | storage_limit).
CREATE FUNCTION app.request_report_export(p_org_id uuid, p_scope public.report_export_scope,
                                          p_report_type public.report_export_type,
                                          p_format public.report_export_format,
                                          p_parameters jsonb, p_enrollment_id uuid DEFAULT NULL)
  RETURNS TABLE (export_id uuid, status public.report_export_status, created boolean,
                 created_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_user uuid := app.current_user_id();
  v_hash text;
  v_existing record;
  v_id uuid;
  v_created timestamptz;
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id() OR v_user IS NULL THEN
    RETURN;
  END IF;
  IF p_scope IS NULL OR p_report_type IS NULL OR p_format IS NULL THEN
    RAISE EXCEPTION 'Missing export details' USING ERRCODE = '22023';
  END IF;
  IF NOT app.report_export_requester_allowed(p_org_id, v_user, p_scope) THEN
    RAISE EXCEPTION 'You cannot export these reports' USING ERRCODE = '42501';
  END IF;
  IF NOT ((p_report_type IN ('completion', 'cohorts', 'learners', 'hours_summary',
                             'hours_entries', 'certificates')
           AND p_scope = 'organization' AND p_format IN ('csv', 'pdf'))
          OR (p_report_type = 'my_report' AND p_scope = 'own' AND p_format IN ('csv', 'pdf'))
          OR (p_report_type = 'evidence_pack' AND p_format = 'zip')) THEN
    RAISE EXCEPTION 'Unsupported export' USING ERRCODE = '22023';
  END IF;
  IF (p_enrollment_id IS NOT NULL) <> (p_report_type = 'evidence_pack') THEN
    RAISE EXCEPTION 'An enrollment is needed for evidence packs only' USING ERRCODE = '22023';
  END IF;
  IF p_report_type = 'evidence_pack' THEN
    IF NOT EXISTS (SELECT 1 FROM public.enrollments e
                    WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id) THEN
      RETURN;
    END IF;
    IF p_scope = 'own' AND NOT app.learner_can_view_hours(p_org_id, p_enrollment_id) THEN
      RETURN;
    END IF;
  END IF;
  -- Filters: a flat object of short scalars (the app validates them first).
  IF p_parameters IS NULL OR jsonb_typeof(p_parameters) <> 'object'
     OR pg_column_size(p_parameters) > 2048
     OR EXISTS (SELECT 1 FROM jsonb_each(p_parameters) x
                 WHERE x.key !~ '^[a-zA-Z][a-zA-Z0-9]{0,39}$'
                    OR jsonb_typeof(x.value) NOT IN ('string', 'number', 'boolean')
                    OR (jsonb_typeof(x.value) = 'string'
                        AND (char_length(x.value #>> '{}') > 100
                             OR (x.value #>> '{}') ~ '[[:cntrl:]]'))) THEN
    RAISE EXCEPTION 'Invalid export filters' USING ERRCODE = '22023';
  END IF;

  v_hash := encode(sha256(convert_to(concat_ws('|', p_org_id::text, v_user::text, p_scope::text,
                                               p_report_type::text, p_format::text,
                                               COALESCE(p_enrollment_id::text, ''),
                                               p_parameters::text), 'UTF8')), 'hex');

  PERFORM app.lock_report_exports(p_org_id);

  SELECT r.id, r.status, r.created_at INTO v_existing
    FROM public.report_exports r
   WHERE r.request_hash = v_hash AND r.status IN ('queued', 'running');
  IF FOUND THEN
    RETURN QUERY SELECT v_existing.id, v_existing.status, false, v_existing.created_at;
    RETURN;
  END IF;

  IF (SELECT count(*) FROM public.report_exports r
       WHERE r.organization_id = p_org_id AND r.requested_by_user_id = v_user
         AND r.status IN ('queued', 'running')) >= 2 THEN
    RAISE EXCEPTION 'You already have 2 exports in progress' USING ERRCODE = '53400',
      DETAIL = 'user_limit';
  END IF;
  IF (SELECT count(*) FROM public.report_exports r
       WHERE r.organization_id = p_org_id AND r.status IN ('queued', 'running')) >= 5 THEN
    RAISE EXCEPTION 'The organization already has 5 exports in progress'
      USING ERRCODE = '53400', DETAIL = 'organization_limit';
  END IF;
  IF app.report_export_storage_used(p_org_id) >= 524288000 THEN
    RAISE EXCEPTION 'The organization''s export storage is full' USING ERRCODE = '53400',
      DETAIL = 'storage_limit';
  END IF;

  INSERT INTO public.report_exports (organization_id, requested_by_user_id, scope, report_type,
                                     format, enrollment_id, parameters, request_hash)
  VALUES (p_org_id, v_user, p_scope, p_report_type, p_format, p_enrollment_id, p_parameters,
          v_hash)
  RETURNING id, created_at INTO v_id, v_created;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'report.export_requested', 'report_export', v_id::text,
          jsonb_build_object('report', p_report_type, 'format', p_format, 'scope', p_scope,
                             'filters', app.report_export_safe_filters(p_parameters)));

  RETURN QUERY SELECT v_id, 'queued'::public.report_export_status, true, v_created;
END $$;

-- Claim ONE due job of the given types for a worker (no session needed): the oldest queued job
-- whose retry time has come, or a running job whose 10-minute lease has run out. p_export_id:
-- only that job (the request that just queued it). Jobs that cannot run any more are failed on
-- the way (queued > 24 hours, or lease lost on the last attempt: stale; requester lost the
-- role: permission_lost). Returns ONE row (the claim and what the worker needs to build the file
-- AS the requester) or NO rows (nothing to do). Never returns a storage key.
CREATE FUNCTION app.claim_report_export(p_types public.report_export_type[],
                                        p_export_id uuid DEFAULT NULL)
  RETURNS TABLE (export_id uuid, claim_token uuid, attempt smallint, organization_id uuid,
                 requested_by_user_id uuid, requester_role public.member_role,
                 scope public.report_export_scope, report_type public.report_export_type,
                 format public.report_export_format, enrollment_id uuid, parameters jsonb,
                 created_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v record;
  v_role public.member_role;
  v_token uuid;
BEGIN
  IF p_types IS NULL OR cardinality(p_types) = 0 OR array_position(p_types, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Name the export types this worker can build' USING ERRCODE = '22023';
  END IF;
  FOR i IN 1..50 LOOP
    SELECT r.* INTO v
      FROM public.report_exports r
     WHERE r.report_type = ANY (p_types)
       AND (p_export_id IS NULL OR r.id = p_export_id)
       AND ((r.status = 'queued' AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= now()))
            OR (r.status = 'running' AND r.claimed_at <= now() - interval '10 minutes'))
     ORDER BY r.created_at, r.id
     LIMIT 1
       FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      RETURN;
    END IF;

    IF v.created_at <= now() - interval '24 hours'
       OR (v.status = 'running' AND v.attempts >= v.max_attempts) THEN
      PERFORM app.report_export_mark_failed(v.id, 'stale');
      CONTINUE;
    END IF;
    IF NOT app.report_export_requester_allowed(v.organization_id, v.requested_by_user_id, v.scope)
       OR (v.report_type = 'evidence_pack' AND v.scope = 'own' AND NOT EXISTS (
             SELECT 1 FROM public.enrollments e
              WHERE e.organization_id = v.organization_id AND e.id = v.enrollment_id
                AND e.user_id = v.requested_by_user_id)) THEN
      PERFORM app.report_export_mark_failed(v.id, 'permission_lost');
      CONTINUE;
    END IF;
    SELECT m.role INTO v_role
      FROM public.memberships m
     WHERE m.organization_id = v.organization_id AND m.user_id = v.requested_by_user_id;

    v_token := gen_random_uuid();
    UPDATE public.report_exports r
       SET status = 'running', claim_token = v_token, claimed_at = now(), started_at = now(),
           attempts = r.attempts + 1, next_attempt_at = NULL
     WHERE r.id = v.id;
    INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                     target_id, details)
    VALUES (v.organization_id, v.requested_by_user_id, 'report.export_started', 'report_export',
            v.id::text, jsonb_build_object('attempt', v.attempts + 1));
    RETURN QUERY SELECT v.id, v_token, (v.attempts + 1)::smallint, v.organization_id,
                        v.requested_by_user_id, v_role, v.scope, v.report_type, v.format,
                        v.enrollment_id, v.parameters, v.created_at;
    RETURN;
  END LOOP;
END $$;

-- Record the built file for the CURRENT claim (unexpired lease). Returns ONE row:
--   ready + the storage key: the caller must store the file under that key NOW, in this same
--          transaction (if storing fails, roll back: nothing is recorded);
--   failed + no key: the organization's 500 MB would be exceeded (storage_limit) - store nothing.
-- NO rows when the claim is not current (taken over, lease expired, already completed or
-- failed): the caller must discard its file. Raises 22023 for impossible values.
CREATE FUNCTION app.complete_report_export(p_export_id uuid, p_claim_token uuid,
                                           p_row_count integer, p_size_bytes integer,
                                           p_sha256 text)
  RETURNS TABLE (status public.report_export_status, storage_key text, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_org uuid;
  v record;
  v_key text;
  v_expires timestamptz;
BEGIN
  IF p_row_count IS NULL OR p_row_count < 0 OR p_row_count > 100000
     OR p_size_bytes IS NULL OR p_size_bytes < 1 OR p_size_bytes > 26214400
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid export file details' USING ERRCODE = '22023';
  END IF;
  SELECT r.organization_id INTO v_org
    FROM public.report_exports r
   WHERE r.id = p_export_id AND r.status = 'running' AND r.claim_token = p_claim_token
     AND r.claimed_at > now() - interval '10 minutes';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- The organization lock first (same order as requests), then the row (re-checked).
  PERFORM app.lock_report_exports(v_org);
  SELECT r.id, r.organization_id, r.requested_by_user_id, r.report_type, r.format INTO v
    FROM public.report_exports r
   WHERE r.id = p_export_id AND r.status = 'running' AND r.claim_token = p_claim_token
     AND r.claimed_at > now() - interval '10 minutes'
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF app.report_export_storage_used(v.organization_id) + p_size_bytes > 524288000 THEN
    PERFORM app.report_export_mark_failed(v.id, 'storage_limit');
    RETURN QUERY SELECT 'failed'::public.report_export_status, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_key := v.organization_id::text || '/' || gen_random_uuid()::text;
  UPDATE public.report_exports r
     SET status = 'ready', storage_key = v_key, row_count = p_row_count,
         size_bytes = p_size_bytes, sha256 = p_sha256, completed_at = now(),
         expires_at = now() + interval '7 days', claim_token = NULL
   WHERE r.id = v.id
  RETURNING r.expires_at INTO v_expires;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (v.organization_id, v.requested_by_user_id, 'report.export_completed', 'report_export',
          v.id::text, jsonb_build_object('report', v.report_type, 'format', v.format,
                                         'rows', p_row_count, 'bytes', p_size_bytes));
  RETURN QUERY SELECT 'ready'::public.report_export_status, v_key, v_expires;
END $$;

-- Report a failed attempt for the CURRENT claim (unexpired lease). storage_unavailable and
-- database_unavailable are retried while attempts remain (back to queued: 1 minute after the
-- 1st attempt, 5 minutes after the 2nd); everything else - and the last attempt - is final.
-- Returns ONE row (the new status) or NO rows (claim not current: nothing changes).
CREATE FUNCTION app.fail_report_export(p_export_id uuid, p_claim_token uuid, p_code text)
  RETURNS TABLE (status public.report_export_status, attempts smallint,
                 next_attempt_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v record;
  v_next timestamptz;
BEGIN
  IF p_code IS NULL OR p_code NOT IN ('too_many_rows', 'too_large', 'permission_lost',
                                      'storage_unavailable', 'database_unavailable', 'timeout',
                                      'unsupported', 'internal') THEN
    RAISE EXCEPTION 'Unknown failure code' USING ERRCODE = '22023';
  END IF;
  SELECT r.id, r.attempts, r.max_attempts INTO v
    FROM public.report_exports r
   WHERE r.id = p_export_id AND r.status = 'running' AND r.claim_token = p_claim_token
     AND r.claimed_at > now() - interval '10 minutes'
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF p_code IN ('storage_unavailable', 'database_unavailable') AND v.attempts < v.max_attempts THEN
    v_next := now() + CASE WHEN v.attempts = 1 THEN interval '1 minute'
                           ELSE interval '5 minutes' END;
    UPDATE public.report_exports r
       SET status = 'queued', claim_token = NULL, claimed_at = NULL, next_attempt_at = v_next
     WHERE r.id = v.id;
    RETURN QUERY SELECT 'queued'::public.report_export_status, v.attempts, v_next;
    RETURN;
  END IF;
  PERFORM app.report_export_mark_failed(v.id, p_code);
  RETURN QUERY SELECT 'failed'::public.report_export_status, v.attempts, NULL::timestamptz;
END $$;

-- May the CALLER download this export now (design §19, R2)? ONE row when the export exists in
-- the session's organization: allowed + the storage key (report.export_downloaded), or not
-- allowed + a reason code and NO key (report.export_download_denied): not_requester |
-- permission_lost | expired | not_ready. NO rows: no session, other organization, unknown id.
CREATE FUNCTION app.report_export_download(p_org_id uuid, p_export_id uuid)
  RETURNS TABLE (allowed boolean, reason text, storage_key text,
                 report_type public.report_export_type, format public.report_export_format,
                 row_count integer, size_bytes integer, sha256 text, completed_at timestamptz,
                 expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_user uuid := app.current_user_id();
  v record;
  v_reason text;
BEGIN
  IF p_org_id IS NULL OR p_export_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR v_user IS NULL THEN
    RETURN;
  END IF;
  SELECT r.* INTO v FROM public.report_exports r
   WHERE r.organization_id = p_org_id AND r.id = p_export_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_reason := CASE
    WHEN v.requested_by_user_id IS DISTINCT FROM v_user THEN 'not_requester'
    WHEN NOT app.report_export_requester_allowed(p_org_id, v_user, v.scope) THEN 'permission_lost'
    WHEN v.status = 'expired' OR (v.status = 'ready' AND v.expires_at <= now()) THEN 'expired'
    WHEN v.status <> 'ready' THEN 'not_ready'
  END;

  IF v_reason IS NOT NULL THEN
    INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                     target_id, details)
    VALUES (p_org_id, v_user, 'report.export_download_denied', 'report_export',
            p_export_id::text, jsonb_build_object('reason', v_reason));
    RETURN QUERY SELECT false, v_reason, NULL::text, NULL::public.report_export_type,
                        NULL::public.report_export_format, NULL::integer, NULL::integer,
                        NULL::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'report.export_downloaded', 'report_export', p_export_id::text,
          jsonb_build_object('report', v.report_type, 'format', v.format));
  RETURN QUERY SELECT true, NULL::text, v.storage_key, v.report_type, v.format, v.row_count,
                      v.size_bytes, v.sha256, v.completed_at, v.expires_at;
END $$;

-- The CALLER's own exports in the session's organization, newest first (any member; no keys, no
-- filters). A ready export past its expiry is reported as expired before clean-up runs.
-- downloadable = ready, not expired and the caller still has the role it needs.
-- p_limit 1..100, p_offset 0..100000 (22023 otherwise).
CREATE FUNCTION app.my_report_exports(p_org_id uuid, p_limit integer, p_offset integer)
  RETURNS TABLE (export_id uuid, scope public.report_export_scope,
                 report_type public.report_export_type, format public.report_export_format,
                 status public.report_export_status, attempts smallint, max_attempts smallint,
                 failure_code text, row_count integer, size_bytes integer, sha256 text,
                 created_at timestamptz, started_at timestamptz, completed_at timestamptz,
                 expires_at timestamptz, next_attempt_at timestamptz, downloadable boolean,
                 total_count bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 OR p_offset IS NULL OR p_offset < 0
     OR p_offset > 100000 THEN
    RAISE EXCEPTION 'Invalid page' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL OR NOT app.is_org_member(p_org_id) THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT r.id, r.scope, r.report_type, r.format,
           CASE WHEN r.status = 'ready' AND r.expires_at <= now()
                THEN 'expired'::public.report_export_status ELSE r.status END,
           r.attempts, r.max_attempts, r.failure_code,
           r.row_count, r.size_bytes, r.sha256, r.created_at, r.started_at, r.completed_at,
           r.expires_at, r.next_attempt_at,
           r.status = 'ready' AND r.expires_at > now()
             AND app.report_export_requester_allowed(p_org_id, r.requested_by_user_id, r.scope),
           count(*) OVER ()
      FROM public.report_exports r
     WHERE r.organization_id = p_org_id
       AND r.requested_by_user_id = app.current_user_id()
     ORDER BY r.created_at DESC, r.id
     LIMIT p_limit OFFSET p_offset;
END $$;

-- Every export of the session's organization, METADATA only, for owners and admins (design §7:
-- not coordinators). No keys, no filters, no download. Raises 42501 for other roles.
CREATE FUNCTION app.org_report_exports(p_org_id uuid, p_limit integer, p_offset integer)
  RETURNS TABLE (export_id uuid, requested_by_name text, requested_by_me boolean,
                 scope public.report_export_scope, report_type public.report_export_type,
                 format public.report_export_format, status public.report_export_status,
                 failure_code text, row_count integer, size_bytes integer,
                 created_at timestamptz, completed_at timestamptz, expires_at timestamptz,
                 total_count bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 OR p_offset IS NULL OR p_offset < 0
     OR p_offset > 100000 THEN
    RAISE EXCEPTION 'Invalid page' USING ERRCODE = '22023';
  END IF;
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR app.current_user_id() IS NULL THEN
    RETURN;
  END IF;
  IF NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only owners and admins can see all exports' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.id, u.name::text, r.requested_by_user_id = app.current_user_id(), r.scope,
           r.report_type, r.format,
           CASE WHEN r.status = 'ready' AND r.expires_at <= now()
                THEN 'expired'::public.report_export_status ELSE r.status END,
           r.failure_code, r.row_count, r.size_bytes, r.created_at, r.completed_at, r.expires_at,
           count(*) OVER ()
      FROM public.report_exports r
      LEFT JOIN public.users u ON u.id = r.requested_by_user_id
     WHERE r.organization_id = p_org_id
     ORDER BY r.created_at DESC, r.id
     LIMIT p_limit OFFSET p_offset;
END $$;

-- Retention (system; no session needed). In one call, at most p_batch_size (1..1000) each of:
--   1. ready exports past expires_at -> expired (report.export_expired)
--   2. queued exports older than 24 hours -> failed "stale" (report.export_failed)
-- then returns expired exports whose file is not deleted yet (including earlier runs' failures)
-- for the caller to delete from storage and confirm with app.confirm_export_deleted. Running
-- jobs are never touched here (a stale claim is taken over or failed by the claim). Idempotent.
CREATE FUNCTION app.expire_report_exports(p_batch_size integer)
  RETURNS TABLE (export_id uuid, organization_id uuid, storage_key text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v record;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;

  WITH due AS (
    SELECT r.id FROM public.report_exports r
     WHERE r.status = 'ready' AND r.expires_at <= now()
     ORDER BY r.expires_at, r.id
     LIMIT p_batch_size
       FOR UPDATE SKIP LOCKED
  ),
  changed AS (
    UPDATE public.report_exports r SET status = 'expired'
      FROM due WHERE r.id = due.id
    RETURNING r.id, r.organization_id
  )
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  SELECT c.organization_id, NULL, 'report.export_expired', 'report_export', c.id::text,
         '{}'::jsonb
    FROM changed c;

  FOR v IN SELECT r.id FROM public.report_exports r
            WHERE r.status = 'queued' AND r.created_at <= now() - interval '24 hours'
            ORDER BY r.created_at, r.id
            LIMIT p_batch_size
              FOR UPDATE SKIP LOCKED LOOP
    PERFORM app.report_export_mark_failed(v.id, 'stale');
  END LOOP;

  RETURN QUERY
    SELECT r.id, r.organization_id, r.storage_key
      FROM public.report_exports r
     WHERE r.status = 'expired' AND r.file_deleted_at IS NULL
     ORDER BY r.expires_at, r.id
     LIMIT p_batch_size;
END $$;

-- Record that an expired export's file was deleted (the caller deleted exactly this key).
-- true = recorded now (report.export_deleted); false = unknown, not expired, other key or
-- already recorded (idempotent).
CREATE FUNCTION app.confirm_export_deleted(p_export_id uuid, p_storage_key text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_org uuid;
BEGIN
  UPDATE public.report_exports r
     SET file_deleted_at = now()
   WHERE r.id = p_export_id AND r.status = 'expired' AND r.storage_key = p_storage_key
     AND r.file_deleted_at IS NULL
  RETURNING r.organization_id INTO v_org;
  IF v_org IS NULL THEN
    RETURN false;
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (v_org, NULL, 'report.export_deleted', 'report_export', p_export_id::text, '{}'::jsonb);
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION
  app.report_export_requester_allowed(uuid, uuid, public.report_export_scope),
  app.report_export_safe_filters(jsonb), app.lock_report_exports(uuid),
  app.report_export_storage_used(uuid), app.report_export_mark_failed(uuid, text),
  app.report_exports_guard(),
  app.request_report_export(uuid, public.report_export_scope, public.report_export_type,
                            public.report_export_format, jsonb, uuid),
  app.claim_report_export(public.report_export_type[], uuid),
  app.complete_report_export(uuid, uuid, integer, integer, text),
  app.fail_report_export(uuid, uuid, text),
  app.report_export_download(uuid, uuid),
  app.my_report_exports(uuid, integer, integer),
  app.org_report_exports(uuid, integer, integer),
  app.expire_report_exports(integer),
  app.confirm_export_deleted(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.request_report_export(uuid, public.report_export_scope, public.report_export_type,
                            public.report_export_format, jsonb, uuid),
  app.claim_report_export(public.report_export_type[], uuid),
  app.complete_report_export(uuid, uuid, integer, integer, text),
  app.fail_report_export(uuid, uuid, text),
  app.report_export_download(uuid, uuid),
  app.my_report_exports(uuid, integer, integer),
  app.org_report_exports(uuid, integer, integer),
  app.expire_report_exports(integer),
  app.confirm_export_deleted(uuid, text) TO credentialtrack_app;
-- The owner role attaches the trigger below.
GRANT EXECUTE ON FUNCTION app.report_exports_guard() TO credentialtrack_owner;

RESET ROLE;

-- ------------------------------------------------------------------------- triggers
CREATE TRIGGER report_exports_guard BEFORE INSERT OR UPDATE ON public.report_exports
  FOR EACH ROW EXECUTE FUNCTION app.report_exports_guard();
