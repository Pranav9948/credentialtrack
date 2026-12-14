CREATE TABLE "api_idempotency_keys" (
	"organization_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"key" text NOT NULL,
	"method_path" text NOT NULL,
	"request_sha256" text NOT NULL,
	"status" text DEFAULT 'in_progress' NOT NULL,
	"response_status" smallint,
	"response_body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "api_idempotency_keys_pkey" PRIMARY KEY("organization_id","integration_id","key"),
	CONSTRAINT "api_idempotency_keys_key_format" CHECK ("api_idempotency_keys"."key" ~ '^[A-Za-z0-9._:-]{1,100}$'),
	CONSTRAINT "api_idempotency_keys_method_path" CHECK (char_length("api_idempotency_keys"."method_path") BETWEEN 1 AND 200),
	CONSTRAINT "api_idempotency_keys_request_sha256" CHECK ("api_idempotency_keys"."request_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "api_idempotency_keys_lifecycle" CHECK (("api_idempotency_keys"."status" = 'in_progress' AND "api_idempotency_keys"."response_status" IS NULL AND "api_idempotency_keys"."response_body" IS NULL)
       OR ("api_idempotency_keys"."status" = 'completed' AND "api_idempotency_keys"."response_status" BETWEEN 100 AND 599)),
	CONSTRAINT "api_idempotency_keys_response_body" CHECK ("api_idempotency_keys"."response_body" IS NULL OR pg_column_size("api_idempotency_keys"."response_body") <= 8192)
);
--> statement-breakpoint
ALTER TABLE "api_idempotency_keys" ADD CONSTRAINT "api_idempotency_keys_integration_fk" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_idempotency_keys_expires_idx" ON "api_idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
-- =====================================================================================
-- Stage 13.2 - external API functions (design Sections 5.4, 14.2, 16).
-- API role:       app.api_authorization_snapshot, app.api_me, app.api_list_events,
--                 app.api_get_event, app.api_replay_event, app.api_list_members,
--                 app.api_list_enrollments, app.api_enroll_learner, app.api_list_certificates,
--                 app.api_get_certificate, app.api_idempotency_begin, app.api_idempotency_finish
-- Processor role: app.processor_retention_cleanup
-- Internal:       app.api_context
-- The API Lambda sets, transaction-locally and only from the authorization snapshot:
--   app.user_id (acting member), app.org_id, app.integration_id, app.integration_client_id.
-- app.api_context re-checks everything (5.4 checks 4-8) inside the business transaction.
-- =====================================================================================
REVOKE ALL ON public.api_idempotency_keys FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.api_idempotency_keys TO credentialtrack_rls;
ALTER TABLE public.api_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_helper_all ON public.api_idempotency_keys AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------- internal helper
CREATE FUNCTION app.api_context(p_scope text) RETURNS public.integrations
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_id uuid := nullif(current_setting('app.integration_id', true), '')::uuid;
  v_client text := nullif(current_setting('app.integration_client_id', true), '');
  v_i public.integrations;
BEGIN
  IF v_id IS NULL OR v_client IS NULL THEN
    RAISE EXCEPTION 'integration_context_missing' USING ERRCODE = '42501';
  END IF;
  v_i := app.integration_guard(v_id, p_scope, v_client);
  IF v_i.organization_id IS DISTINCT FROM app.current_org_id()
     OR v_i.acting_user_id IS DISTINCT FROM app.current_user_id() THEN
    RAISE EXCEPTION 'integration_context_mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN v_i;
END $$;

-- --------------------------------------------------------------------------- API role

-- 5.4 check 3: everything the API Lambda needs to decide, read fresh on every request.
-- Unknown client -> no row.
CREATE FUNCTION app.api_authorization_snapshot(p_cognito_client_id text)
  RETURNS TABLE (client_status text, integration_id uuid, integration_status text,
                 organization_id uuid, organization_status text, scopes text[],
                 acting_user_id uuid, acting_member_role text, acting_member_status text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT c.status, i.id, i.status::text, i.organization_id, o.status::text, i.scopes,
           i.acting_user_id, m.role::text, m.status::text
      FROM public.integration_api_clients c
      JOIN public.integrations i
        ON i.organization_id = c.organization_id AND i.id = c.integration_id
      JOIN public.organizations o ON o.id = i.organization_id
      LEFT JOIN public.memberships m
        ON m.organization_id = i.organization_id AND m.user_id = i.acting_user_id
     WHERE c.cognito_client_id = p_cognito_client_id $$;

CREATE FUNCTION app.api_me()
  RETURNS TABLE (integration_name text, organization_name text, scopes text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_i public.integrations := app.api_context(NULL);
BEGIN
  RETURN QUERY
    SELECT v_i.name, o.name, v_i.scopes FROM public.organizations o
     WHERE o.id = v_i.organization_id;
END $$;

-- Events of THIS integration, newest first, keyset paging (cursor = last event id).
CREATE FUNCTION app.api_list_events(p_status text, p_event_type text, p_after uuid,
                                    p_limit integer)
  RETURNS TABLE (event_id uuid, event_type text, status text, attempts smallint,
                 replay_count smallint, received_at timestamptz, completed_at timestamptz,
                 last_error_code text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_i public.integrations := app.api_context('events.read');
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_cursor public.inbound_events;
BEGIN
  IF p_after IS NOT NULL THEN
    SELECT * INTO v_cursor FROM public.inbound_events e
     WHERE e.organization_id = v_i.organization_id AND e.integration_id = v_i.id
       AND e.id = p_after;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid_cursor' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN QUERY
    SELECT e.id, e.event_type, e.status::text, e.attempts, e.replay_count, e.received_at,
           e.completed_at, e.last_error_code
      FROM public.inbound_events e
     WHERE e.organization_id = v_i.organization_id AND e.integration_id = v_i.id
       AND (p_status IS NULL OR e.status::text = p_status)
       AND (p_event_type IS NULL OR e.event_type = p_event_type)
       AND (p_after IS NULL OR (e.received_at, e.id) < (v_cursor.received_at, v_cursor.id))
     ORDER BY e.received_at DESC, e.id DESC
     LIMIT v_limit;
END $$;

-- One event of THIS integration with its attempt history (never the payload).
CREATE FUNCTION app.api_get_event(p_event_id uuid)
  RETURNS TABLE (event_id uuid, event_type text, status text, attempts smallint,
                 replay_count smallint, received_at timestamptz, completed_at timestamptz,
                 last_error_code text, result_ref jsonb, attempt_history jsonb)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_i public.integrations := app.api_context('events.read');
BEGIN
  RETURN QUERY
    SELECT e.id, e.event_type, e.status::text, e.attempts, e.replay_count, e.received_at,
           e.completed_at, e.last_error_code, e.result_ref,
           coalesce((SELECT jsonb_agg(jsonb_build_object(
                        'attemptNo', a.attempt_no, 'replayNo', a.replay_no,
                        'startedAt', a.started_at, 'finishedAt', a.finished_at,
                        'outcome', a.outcome, 'errorCode', a.error_code)
                      ORDER BY a.replay_no, a.attempt_no)
                       FROM public.inbound_event_attempts a
                      WHERE a.organization_id = e.organization_id AND a.event_id = e.id),
                    '[]'::jsonb)
      FROM public.inbound_events e
     WHERE e.organization_id = v_i.organization_id AND e.integration_id = v_i.id
       AND e.id = p_event_id;
END $$;

CREATE FUNCTION app.api_replay_event(p_event_id uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_i public.integrations := app.api_context('events.replay');
BEGIN
  RETURN app.integration_replay_core(v_i.organization_id, v_i.id, p_event_id,
                                     v_i.acting_user_id, 'api');
END $$;

-- Members: ids, role and status only (no names, no emails). Keyset by user id.
CREATE FUNCTION app.api_list_members(p_role text, p_after uuid, p_limit integer)
  RETURNS TABLE (user_id uuid, role text, status text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_i public.integrations := app.api_context('members.read');
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
BEGIN
  IF p_role IS NOT NULL
     AND p_role NOT IN ('owner', 'admin', 'coordinator', 'assessor', 'learner') THEN
    RAISE EXCEPTION 'invalid_role' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT m.user_id, m.role::text, m.status::text
      FROM public.memberships m
     WHERE m.organization_id = v_i.organization_id
       AND (p_role IS NULL OR m.role::text = p_role)
       AND (p_after IS NULL OR m.user_id > p_after)
     ORDER BY m.user_id
     LIMIT v_limit;
END $$;

CREATE FUNCTION app.api_list_enrollments(p_cohort_id uuid, p_after uuid, p_limit integer)
  RETURNS TABLE (enrollment_id uuid, cohort_id uuid, learner_id uuid, status text,
                 enrolled_at timestamptz, completed_at timestamptz, withdrawn_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_i public.integrations := app.api_context('enrollments.read');
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
BEGIN
  RETURN QUERY
    SELECT e.id, e.cohort_id, e.user_id, e.status::text, e.created_at, e.completed_at,
           e.withdrawn_at
      FROM public.enrollments e
     WHERE e.organization_id = v_i.organization_id
       AND (p_cohort_id IS NULL OR e.cohort_id = p_cohort_id)
       AND (p_after IS NULL OR e.id > p_after)
     ORDER BY e.id
     LIMIT v_limit;
END $$;

CREATE FUNCTION app.api_enroll_learner(p_cohort_id uuid, p_learner_id uuid)
  RETURNS TABLE (enrollment_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_i public.integrations := app.api_context('enrollments.write');
BEGIN
  RETURN QUERY SELECT * FROM app.integration_enroll_core(
    v_i.organization_id, v_i.id, v_i.acting_user_id, p_cohort_id, p_learner_id, 'api');
END $$;

-- Certificates: ids, status and dates only (certificates.read -> certificates:issue).
CREATE FUNCTION app.api_list_certificates(p_status text, p_issued_since timestamptz,
                                          p_after uuid, p_limit integer)
  RETURNS TABLE (certificate_id uuid, learner_id uuid, program_id uuid, status text,
                 issued_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_i public.integrations := app.api_context('certificates.read');
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
BEGIN
  IF p_status IS NOT NULL AND p_status NOT IN ('valid', 'revoked') THEN
    RAISE EXCEPTION 'invalid_status' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT c.id, c.learner_user_id, c.program_id, c.status::text, c.issued_at, c.expires_at
      FROM public.certificates c
     WHERE c.organization_id = v_i.organization_id
       AND (p_status IS NULL OR c.status::text = p_status)
       AND (p_issued_since IS NULL OR c.issued_at >= p_issued_since)
       AND (p_after IS NULL OR c.id > p_after)
     ORDER BY c.id
     LIMIT v_limit;
END $$;

CREATE FUNCTION app.api_get_certificate(p_certificate_id uuid)
  RETURNS TABLE (certificate_id uuid, learner_id uuid, program_id uuid, status text,
                 issued_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_i public.integrations := app.api_context('certificates.read');
BEGIN
  RETURN QUERY
    SELECT c.id, c.learner_user_id, c.program_id, c.status::text, c.issued_at, c.expires_at
      FROM public.certificates c
     WHERE c.organization_id = v_i.organization_id AND c.id = p_certificate_id;
END $$;

-- Idempotency (24 hours, per integration). state: started | in_progress | completed | mismatch.
CREATE FUNCTION app.api_idempotency_begin(p_key text, p_method_path text,
                                          p_request_sha256 text)
  RETURNS TABLE (state text, response_status smallint, response_body jsonb)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_i public.integrations := app.api_context(NULL);
  v_k public.api_idempotency_keys;
  v_inserted boolean;
BEGIN
  DELETE FROM public.api_idempotency_keys k
   WHERE k.organization_id = v_i.organization_id AND k.integration_id = v_i.id
     AND k.key = p_key AND k.expires_at <= now();
  INSERT INTO public.api_idempotency_keys (organization_id, integration_id, key, method_path,
                                           request_sha256, expires_at)
  VALUES (v_i.organization_id, v_i.id, p_key, p_method_path, p_request_sha256,
          now() + interval '24 hours')
  ON CONFLICT ON CONSTRAINT api_idempotency_keys_pkey DO NOTHING;
  v_inserted := FOUND;
  IF v_inserted THEN
    state := 'started'; RETURN NEXT; RETURN;
  END IF;
  SELECT * INTO v_k FROM public.api_idempotency_keys k
   WHERE k.organization_id = v_i.organization_id AND k.integration_id = v_i.id
     AND k.key = p_key;
  IF v_k.method_path IS DISTINCT FROM p_method_path
     OR v_k.request_sha256 IS DISTINCT FROM p_request_sha256 THEN
    state := 'mismatch';
  ELSIF v_k.status = 'in_progress' THEN
    state := 'in_progress';
  ELSE
    state := 'completed'; response_status := v_k.response_status;
    response_body := v_k.response_body;
  END IF;
  RETURN NEXT;
END $$;

CREATE FUNCTION app.api_idempotency_finish(p_key text, p_response_status smallint,
                                           p_response_body jsonb) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_i public.integrations := app.api_context(NULL);
BEGIN
  UPDATE public.api_idempotency_keys k
     SET status = 'completed', response_status = p_response_status,
         response_body = p_response_body
   WHERE k.organization_id = v_i.organization_id AND k.integration_id = v_i.id
     AND k.key = p_key AND k.status = 'in_progress';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idempotency_key_not_found' USING ERRCODE = 'P0002';
  END IF;
END $$;

-- --------------------------------------------------------------------- processor role

-- Hourly system job (no tenant context; bounded batches): purge payloads 30 days after the
-- final state, delete events 180 days after it, drop expired idempotency keys, and revoke
-- signing secrets whose 7-day overlap has ended.
CREATE FUNCTION app.processor_retention_cleanup() RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_purged integer;
  v_deleted integer;
  v_keys integer;
  v_secrets integer;
BEGIN
  UPDATE public.inbound_events e
     SET payload = NULL, payload_purged_at = now(), updated_at = now()
   WHERE e.id IN (SELECT x.id FROM public.inbound_events x
                   WHERE x.status IN ('succeeded', 'failed', 'dead_lettered')
                     AND x.completed_at < now() - interval '30 days' AND x.payload IS NOT NULL
                   LIMIT 5000);
  GET DIAGNOSTICS v_purged = ROW_COUNT;
  DELETE FROM public.inbound_events e
   WHERE e.id IN (SELECT x.id FROM public.inbound_events x
                   WHERE x.status IN ('succeeded', 'failed', 'dead_lettered')
                     AND x.completed_at < now() - interval '180 days'
                   LIMIT 5000);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  DELETE FROM public.api_idempotency_keys k WHERE k.expires_at <= now();
  GET DIAGNOSTICS v_keys = ROW_COUNT;
  UPDATE public.integration_signing_secrets s
     SET status = 'revoked', revoked_at = now(), kms_key_arn = NULL, encrypted_data_key = NULL,
         iv = NULL, ciphertext = NULL, auth_tag = NULL
   WHERE s.status = 'retiring' AND s.retire_at <= now();
  GET DIAGNOSTICS v_secrets = ROW_COUNT;
  RETURN jsonb_build_object('payloadsPurged', v_purged, 'eventsDeleted', v_deleted,
                            'idempotencyKeysDeleted', v_keys, 'secretsRetired', v_secrets);
END $$;

-- ------------------------------------------------------------------------- grants
REVOKE ALL ON FUNCTION app.api_context(text),
  app.api_authorization_snapshot(text), app.api_me(),
  app.api_list_events(text, text, uuid, integer), app.api_get_event(uuid),
  app.api_replay_event(uuid), app.api_list_members(text, uuid, integer),
  app.api_list_enrollments(uuid, uuid, integer), app.api_enroll_learner(uuid, uuid),
  app.api_list_certificates(text, timestamptz, uuid, integer), app.api_get_certificate(uuid),
  app.api_idempotency_begin(text, text, text), app.api_idempotency_finish(text, smallint, jsonb),
  app.processor_retention_cleanup()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.api_authorization_snapshot(text), app.api_me(),
  app.api_list_events(text, text, uuid, integer), app.api_get_event(uuid),
  app.api_replay_event(uuid), app.api_list_members(text, uuid, integer),
  app.api_list_enrollments(uuid, uuid, integer), app.api_enroll_learner(uuid, uuid),
  app.api_list_certificates(text, timestamptz, uuid, integer), app.api_get_certificate(uuid),
  app.api_idempotency_begin(text, text, text), app.api_idempotency_finish(text, smallint, jsonb)
  TO credentialtrack_integration_api;
GRANT EXECUTE ON FUNCTION app.processor_retention_cleanup()
  TO credentialtrack_integration_processor;

RESET ROLE;
