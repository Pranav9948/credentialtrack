CREATE TYPE "public"."inbound_event_status" AS ENUM('pending', 'processing', 'retrying', 'succeeded', 'failed', 'dead_lettered');--> statement-breakpoint
CREATE TABLE "inbound_event_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"attempt_no" smallint NOT NULL,
	"replay_no" smallint DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"outcome" text,
	"error_code" text,
	CONSTRAINT "inbound_event_attempts_key" UNIQUE("organization_id","event_id","replay_no","attempt_no"),
	CONSTRAINT "inbound_event_attempts_attempt_no" CHECK ("inbound_event_attempts"."attempt_no" BETWEEN 1 AND 10),
	CONSTRAINT "inbound_event_attempts_outcome" CHECK (("inbound_event_attempts"."outcome" IS NULL AND "inbound_event_attempts"."finished_at" IS NULL)
       OR ("inbound_event_attempts"."outcome" IN ('succeeded', 'transient_error', 'permanent_error', 'lease_expired')
            AND "inbound_event_attempts"."finished_at" IS NOT NULL)),
	CONSTRAINT "inbound_event_attempts_error_code" CHECK ("inbound_event_attempts"."error_code" IS NULL OR "inbound_event_attempts"."error_code" ~ '^[a-z][a-z0-9_]{0,63}$')
);
--> statement-breakpoint
CREATE TABLE "inbound_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"delivery_id" text NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb,
	"payload_sha256" text NOT NULL,
	"signing_secret_id" uuid,
	"status" "inbound_event_status" DEFAULT 'pending' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"max_attempts" smallint DEFAULT 6 NOT NULL,
	"replay_count" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"last_error_code" text,
	"result_ref" jsonb,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"payload_purged_at" timestamp with time zone,
	CONSTRAINT "inbound_events_delivery_key" UNIQUE("integration_id","delivery_id"),
	CONSTRAINT "inbound_events_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "inbound_events_delivery_id_format" CHECK ("inbound_events"."delivery_id" ~ '^[A-Za-z0-9._:-]{1,100}$'),
	CONSTRAINT "inbound_events_event_type" CHECK ("inbound_events"."event_type" IN ('ping', 'enrollment.requested')),
	CONSTRAINT "inbound_events_payload" CHECK ("inbound_events"."payload" IS NULL OR (jsonb_typeof("inbound_events"."payload") = 'object' AND pg_column_size("inbound_events"."payload") <= 65536)),
	CONSTRAINT "inbound_events_payload_sha256" CHECK ("inbound_events"."payload_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "inbound_events_attempts" CHECK ("inbound_events"."max_attempts" BETWEEN 1 AND 10 AND "inbound_events"."attempts" BETWEEN 0 AND "inbound_events"."max_attempts"
       AND "inbound_events"."replay_count" BETWEEN 0 AND 100),
	CONSTRAINT "inbound_events_error_code" CHECK ("inbound_events"."last_error_code" IS NULL OR "inbound_events"."last_error_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "inbound_events_result_ref" CHECK ("inbound_events"."result_ref" IS NULL OR (jsonb_typeof("inbound_events"."result_ref") = 'object' AND pg_column_size("inbound_events"."result_ref") <= 1024)),
	CONSTRAINT "inbound_events_lifecycle" CHECK (("inbound_events"."status" = 'processing'
            AND "inbound_events"."claim_token" IS NOT NULL AND "inbound_events"."lease_expires_at" IS NOT NULL
            AND "inbound_events"."completed_at" IS NULL AND "inbound_events"."attempts" >= 1)
       OR ("inbound_events"."status" IN ('pending', 'retrying')
            AND "inbound_events"."claim_token" IS NULL AND "inbound_events"."lease_expires_at" IS NULL AND "inbound_events"."completed_at" IS NULL)
       OR ("inbound_events"."status" IN ('succeeded', 'failed', 'dead_lettered')
            AND "inbound_events"."claim_token" IS NULL AND "inbound_events"."lease_expires_at" IS NULL AND "inbound_events"."completed_at" IS NOT NULL)),
	CONSTRAINT "inbound_events_purge" CHECK (("inbound_events"."payload_purged_at" IS NULL) = ("inbound_events"."payload" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "inbound_event_attempts" ADD CONSTRAINT "inbound_event_attempts_event_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "public"."inbound_events"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD CONSTRAINT "inbound_events_integration_fk" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inbound_events_integration_idx" ON "inbound_events" USING btree ("organization_id","integration_id","received_at");--> statement-breakpoint
CREATE INDEX "inbound_events_due_idx" ON "inbound_events" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "inbound_events_lease_idx" ON "inbound_events" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "inbound_events_completed_idx" ON "inbound_events" USING btree ("status","completed_at");--> statement-breakpoint
-- =====================================================================================
-- Stage 13.2 - inbound events: the authoritative queue (design Sections 7, 10-12, 14).
-- Ingest role:    app.ingest_resolve_integration, app.ingest_active_signing_secrets,
--                 app.ingest_record_event
-- Processor role: app.processor_claim_events, app.processor_handle_ping,
--                 app.processor_handle_enrollment_requested, app.processor_complete_event,
--                 app.processor_fail_event   (+ app.processor_retention_cleanup in 0050)
-- Web app:        app.integration_archive, app.integration_admin_replay
-- Internal:       app.integration_enroll_core, app.integration_replay_core,
--                 app.processor_claimed_event
-- Rules as in 0048 (SECURITY DEFINER, owner credentialtrack_rls, search_path pg_catalog, pg_temp).
-- =====================================================================================
REVOKE ALL ON public.inbound_events, public.inbound_event_attempts FROM PUBLIC, credentialtrack_app;
GRANT SELECT ON public.inbound_events, public.inbound_event_attempts TO credentialtrack_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inbound_events, public.inbound_event_attempts
  TO credentialtrack_rls;

ALTER TABLE public.inbound_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inbound_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inbound_event_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inbound_event_attempts FORCE ROW LEVEL SECURITY;

CREATE POLICY inbound_events_select ON public.inbound_events FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));
CREATE POLICY inbound_event_attempts_select ON public.inbound_event_attempts FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));
CREATE POLICY rls_helper_all ON public.inbound_events AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.inbound_event_attempts AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- --------------------------------------------------------------- internal: shared cores

-- Enrolls a learner for an integration (API and processor). A plain INSERT: the existing
-- enrollments guard trigger (learner active, cohort open, program not archived), foreign keys
-- and the open-enrollment unique index all apply. Already enrolled -> 'already_enrolled'.
CREATE FUNCTION app.integration_enroll_core(p_org_id uuid, p_integration_id uuid,
                                            p_acting_user_id uuid, p_cohort_id uuid,
                                            p_learner_id uuid, p_source text)
  RETURNS TABLE (enrollment_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.cohorts c
                  WHERE c.organization_id = p_org_id AND c.id = p_cohort_id) THEN
    RAISE EXCEPTION 'cohort_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.memberships m
                  WHERE m.organization_id = p_org_id AND m.user_id = p_learner_id
                    AND m.status = 'active' AND m.role = 'learner') THEN
    RAISE EXCEPTION 'learner_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT e.id INTO v_id FROM public.enrollments e
   WHERE e.organization_id = p_org_id AND e.cohort_id = p_cohort_id
     AND e.user_id = p_learner_id AND e.status IN ('active', 'completed')
   LIMIT 1;
  IF FOUND THEN
    enrollment_id := v_id; outcome := 'already_enrolled'; RETURN NEXT; RETURN;
  END IF;
  BEGIN
    INSERT INTO public.enrollments (organization_id, cohort_id, user_id, enrolled_by_user_id)
    VALUES (p_org_id, p_cohort_id, p_learner_id, p_acting_user_id)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    SELECT e.id INTO v_id FROM public.enrollments e
     WHERE e.organization_id = p_org_id AND e.cohort_id = p_cohort_id
       AND e.user_id = p_learner_id AND e.status IN ('active', 'completed')
     LIMIT 1;
    enrollment_id := v_id; outcome := 'already_enrolled'; RETURN NEXT; RETURN;
  END;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, p_acting_user_id, 'enrollment.created', 'enrollment', v_id::text,
          jsonb_build_object('cohortId', p_cohort_id, 'userId', p_learner_id,
                             'integrationId', p_integration_id, 'source', p_source));
  enrollment_id := v_id; outcome := 'created'; RETURN NEXT;
END $$;

-- Puts a failed or dead-lettered event back in the queue (web admin or API replay).
-- p_integration_id NULL = any integration of the organization (web); otherwise only that one.
CREATE FUNCTION app.integration_replay_core(p_org_id uuid, p_integration_id uuid,
                                            p_event_id uuid, p_actor_user_id uuid,
                                            p_source text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_e public.inbound_events;
BEGIN
  SELECT * INTO v_e FROM public.inbound_events e
   WHERE e.organization_id = p_org_id AND e.id = p_event_id
     AND (p_integration_id IS NULL OR e.integration_id = p_integration_id)
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'event_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_e.status NOT IN ('failed', 'dead_lettered') THEN
    RAISE EXCEPTION 'event_not_replayable' USING ERRCODE = '23514';
  END IF;
  IF v_e.payload IS NULL THEN
    RAISE EXCEPTION 'event_payload_purged' USING ERRCODE = '23514';
  END IF;
  IF v_e.replay_count >= 100 THEN
    RAISE EXCEPTION 'event_replay_limit' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.integrations i
                  WHERE i.organization_id = p_org_id AND i.id = v_e.integration_id
                    AND i.status = 'active') THEN
    RAISE EXCEPTION 'integration_inactive' USING ERRCODE = '23514';
  END IF;
  UPDATE public.inbound_events e
     SET status = 'pending', attempts = 0, replay_count = e.replay_count + 1,
         next_attempt_at = now(), last_error_code = NULL, completed_at = NULL,
         result_ref = NULL, updated_at = now()
   WHERE e.organization_id = p_org_id AND e.id = p_event_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, p_actor_user_id, 'integration.event_replayed', 'inbound_event',
          p_event_id::text,
          jsonb_build_object('integrationId', v_e.integration_id, 'source', p_source,
                             'replayNo', v_e.replay_count + 1));
  RETURN 'pending';
END $$;

-- The event claimed by this processor run: exists, processing, same claim token, lease valid.
CREATE FUNCTION app.processor_claimed_event(p_event_id uuid, p_claim_token uuid)
  RETURNS public.inbound_events
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_e public.inbound_events;
BEGIN
  SELECT * INTO v_e FROM public.inbound_events e WHERE e.id = p_event_id FOR UPDATE;
  IF NOT FOUND OR v_e.status <> 'processing' OR p_claim_token IS NULL
     OR v_e.claim_token IS DISTINCT FROM p_claim_token OR v_e.lease_expires_at <= now() THEN
    RAISE EXCEPTION 'claim_invalid' USING ERRCODE = '42501';
  END IF;
  RETURN v_e;
END $$;

-- ------------------------------------------------------------------------ ingest role

-- Resolves a webhook URL's public id (before the HMAC check). Inactive -> no row.
CREATE FUNCTION app.ingest_resolve_integration(p_public_id text)
  RETURNS TABLE (integration_id uuid, organization_id uuid, allowed_event_types text[],
                 rate_limits jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT i.id, i.organization_id, i.allowed_event_types, i.rate_limits
      FROM public.integrations i
      JOIN public.organizations o ON o.id = i.organization_id
     WHERE i.public_id = p_public_id AND i.status = 'active' AND o.status = 'active' $$;

-- The ENCRYPTED usable signing secrets (active, or retiring within the overlap) of an active
-- integration. Useless without kms:Decrypt with the matching encryption context.
CREATE FUNCTION app.ingest_active_signing_secrets(p_integration_id uuid)
  RETURNS TABLE (secret_id uuid, organization_id uuid, version smallint, kms_key_arn text,
                 encrypted_data_key bytea, iv bytea, ciphertext bytea, auth_tag bytea)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT s.id, s.organization_id, s.version, s.kms_key_arn, s.encrypted_data_key, s.iv,
           s.ciphertext, s.auth_tag
      FROM public.integrations i
      JOIN public.organizations o ON o.id = i.organization_id
      JOIN public.integration_signing_secrets s
        ON s.organization_id = i.organization_id AND s.integration_id = i.id
     WHERE i.id = p_integration_id AND i.status = 'active' AND o.status = 'active'
       AND (s.status = 'active' OR (s.status = 'retiring' AND s.retire_at > now()))
     ORDER BY s.version DESC $$;

-- Records a VERIFIED event (the Lambda checked the HMAC with p_secret_id). The organization is
-- copied from the integration row, never taken from the caller. Duplicate delivery id ->
-- duplicate = true (payload_conflict when the body differs).
CREATE FUNCTION app.ingest_record_event(p_integration_id uuid, p_secret_id uuid,
                                        p_delivery_id text, p_event_type text,
                                        p_payload jsonb, p_payload_sha256 text)
  RETURNS TABLE (event_id uuid, event_status text, duplicate boolean, payload_conflict boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_i public.integrations;
  v_id uuid;
  v_existing public.inbound_events;
BEGIN
  SELECT * INTO v_i FROM public.integrations i WHERE i.id = p_integration_id FOR SHARE;
  IF NOT FOUND OR v_i.status <> 'active'
     OR NOT EXISTS (SELECT 1 FROM public.organizations o
                     WHERE o.id = v_i.organization_id AND o.status = 'active') THEN
    RAISE EXCEPTION 'integration_inactive' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.integration_signing_secrets s
                  WHERE s.organization_id = v_i.organization_id AND s.integration_id = v_i.id
                    AND s.id = p_secret_id
                    AND (s.status = 'active' OR (s.status = 'retiring' AND s.retire_at > now()))) THEN
    RAISE EXCEPTION 'secret_invalid' USING ERRCODE = '42501';
  END IF;
  IF NOT (p_event_type = ANY (v_i.allowed_event_types)) THEN
    RAISE EXCEPTION 'event_type_not_allowed' USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.inbound_events (organization_id, integration_id, delivery_id, event_type,
                                     payload, payload_sha256, signing_secret_id)
  VALUES (v_i.organization_id, v_i.id, p_delivery_id, p_event_type, p_payload,
          p_payload_sha256, p_secret_id)
  ON CONFLICT ON CONSTRAINT inbound_events_delivery_key DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    event_id := v_id; event_status := 'pending'; duplicate := false; payload_conflict := false;
    RETURN NEXT; RETURN;
  END IF;
  SELECT * INTO v_existing FROM public.inbound_events e
   WHERE e.organization_id = v_i.organization_id AND e.integration_id = v_i.id
     AND e.delivery_id = p_delivery_id;
  event_id := v_existing.id; event_status := v_existing.status::text; duplicate := true;
  payload_conflict := v_existing.payload_sha256 IS DISTINCT FROM p_payload_sha256;
  RETURN NEXT;
END $$;

-- --------------------------------------------------------------------- processor role

-- T1: claims up to p_limit (1-50) due events of active integrations with a 10-minute lease.
-- Expired leases are recorded first (attempt outcome lease_expired), then retried or
-- dead-lettered. The payload is NOT returned: the handlers read it themselves.
CREATE FUNCTION app.processor_claim_events(p_limit integer)
  RETURNS TABLE (event_id uuid, claim_token uuid, event_type text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
  r record;
  v_token uuid;
BEGIN
  FOR r IN
    SELECT e.organization_id, e.id, e.attempts, e.max_attempts, e.replay_count
      FROM public.inbound_events e
     WHERE e.status = 'processing' AND e.lease_expires_at <= now()
     ORDER BY e.lease_expires_at
     LIMIT 100
       FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.inbound_event_attempts a
       SET finished_at = now(), outcome = 'lease_expired', error_code = 'lease_expired'
     WHERE a.organization_id = r.organization_id AND a.event_id = r.id
       AND a.replay_no = r.replay_count AND a.attempt_no = r.attempts AND a.finished_at IS NULL;
    IF r.attempts >= r.max_attempts THEN
      UPDATE public.inbound_events e
         SET status = 'dead_lettered', claim_token = NULL, lease_expires_at = NULL,
             completed_at = now(), last_error_code = 'lease_expired', updated_at = now()
       WHERE e.organization_id = r.organization_id AND e.id = r.id;
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      VALUES (r.organization_id, NULL, 'integration.event_dead_lettered', 'inbound_event',
              r.id::text, jsonb_build_object('errorCode', 'lease_expired'));
    ELSE
      UPDATE public.inbound_events e
         SET status = 'retrying', claim_token = NULL, lease_expires_at = NULL,
             next_attempt_at = now(), last_error_code = 'lease_expired', updated_at = now()
       WHERE e.organization_id = r.organization_id AND e.id = r.id;
    END IF;
  END LOOP;

  FOR r IN
    SELECT e.organization_id, e.id, e.event_type, e.attempts, e.replay_count
      FROM public.inbound_events e
      JOIN public.integrations i
        ON i.organization_id = e.organization_id AND i.id = e.integration_id
      JOIN public.organizations o ON o.id = e.organization_id
     WHERE e.status IN ('pending', 'retrying') AND e.next_attempt_at <= now()
       AND i.status = 'active' AND o.status = 'active'
     ORDER BY e.next_attempt_at, e.received_at
     LIMIT v_limit
       FOR UPDATE OF e SKIP LOCKED
  LOOP
    v_token := gen_random_uuid();
    UPDATE public.inbound_events e
       SET status = 'processing', claim_token = v_token,
           lease_expires_at = now() + interval '10 minutes', attempts = e.attempts + 1,
           updated_at = now()
     WHERE e.organization_id = r.organization_id AND e.id = r.id;
    INSERT INTO public.inbound_event_attempts (organization_id, event_id, attempt_no, replay_no)
    VALUES (r.organization_id, r.id, r.attempts + 1, r.replay_count);
    event_id := r.id; claim_token := v_token; event_type := r.event_type;
    RETURN NEXT;
  END LOOP;
END $$;

-- T2 handler: ping. Proves the integration is configured; changes nothing.
CREATE FUNCTION app.processor_handle_ping(p_event_id uuid, p_claim_token uuid)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_e public.inbound_events := app.processor_claimed_event(p_event_id, p_claim_token);
  v_i public.integrations;
BEGIN
  IF v_e.event_type <> 'ping' THEN
    RAISE EXCEPTION 'wrong_handler' USING ERRCODE = '22023';
  END IF;
  v_i := app.integration_guard(v_e.integration_id, NULL, NULL);
  IF v_i.organization_id IS DISTINCT FROM v_e.organization_id
     OR NOT ('ping' = ANY (v_i.allowed_event_types)) THEN
    RAISE EXCEPTION 'event_type_not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('result', 'pong');
END $$;

-- T2 handler: enrollment.requested {cohortId, learnerId}. Runs as the acting member of the
-- event's integration in the event's organization (RLS context set for this transaction).
CREATE FUNCTION app.processor_handle_enrollment_requested(p_event_id uuid, p_claim_token uuid)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_e public.inbound_events := app.processor_claimed_event(p_event_id, p_claim_token);
  v_i public.integrations;
  v_cohort text;
  v_learner text;
  v_result record;
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF v_e.event_type <> 'enrollment.requested' THEN
    RAISE EXCEPTION 'wrong_handler' USING ERRCODE = '22023';
  END IF;
  v_i := app.integration_guard(v_e.integration_id, 'enrollments.write', NULL);
  IF v_i.organization_id IS DISTINCT FROM v_e.organization_id
     OR NOT ('enrollment.requested' = ANY (v_i.allowed_event_types)) THEN
    RAISE EXCEPTION 'event_type_not_allowed' USING ERRCODE = '42501';
  END IF;
  v_cohort := v_e.payload ->> 'cohortId';
  v_learner := v_e.payload ->> 'learnerId';
  IF v_cohort IS NULL OR v_learner IS NULL
     OR v_cohort !~ c_uuid OR v_learner !~ c_uuid THEN
    RAISE EXCEPTION 'invalid_payload' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.user_id', v_i.acting_user_id::text, true),
          set_config('app.org_id', v_i.organization_id::text, true);
  SELECT * INTO v_result FROM app.integration_enroll_core(
    v_i.organization_id, v_i.id, v_i.acting_user_id, v_cohort::uuid, v_learner::uuid, 'webhook');
  RETURN jsonb_build_object('enrollmentId', v_result.enrollment_id, 'outcome', v_result.outcome);
END $$;

-- T2 completion (same transaction as the handler).
CREATE FUNCTION app.processor_complete_event(p_event_id uuid, p_claim_token uuid,
                                             p_result jsonb)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_e public.inbound_events := app.processor_claimed_event(p_event_id, p_claim_token);
BEGIN
  UPDATE public.inbound_events e
     SET status = 'succeeded', claim_token = NULL, lease_expires_at = NULL,
         completed_at = now(), last_error_code = NULL, result_ref = p_result, updated_at = now()
   WHERE e.organization_id = v_e.organization_id AND e.id = v_e.id;
  UPDATE public.inbound_event_attempts a SET finished_at = now(), outcome = 'succeeded'
   WHERE a.organization_id = v_e.organization_id AND a.event_id = v_e.id
     AND a.replay_no = v_e.replay_count AND a.attempt_no = v_e.attempts AND a.finished_at IS NULL;
  RETURN 'succeeded';
END $$;

-- T3: records a failed attempt. Permanent -> failed; out of attempts -> dead_lettered (audited);
-- otherwise retrying after 1 m, 5 m, 15 m, 1 h, 4 h. An archived integration fails permanently.
CREATE FUNCTION app.processor_fail_event(p_event_id uuid, p_claim_token uuid,
                                         p_error_code text, p_permanent boolean)
  RETURNS TABLE (event_status text, next_attempt_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_e public.inbound_events := app.processor_claimed_event(p_event_id, p_claim_token);
  v_code text := CASE WHEN p_error_code ~ '^[a-z][a-z0-9_]{0,63}$' THEN p_error_code
                      ELSE 'internal' END;
  v_permanent boolean := coalesce(p_permanent, false);
  v_status public.inbound_event_status;
  v_next timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM public.integrations i
              WHERE i.organization_id = v_e.organization_id AND i.id = v_e.integration_id
                AND i.status = 'archived') THEN
    v_permanent := true;
    v_code := 'integration_archived';
  END IF;
  UPDATE public.inbound_event_attempts a
     SET finished_at = now(),
         outcome = CASE WHEN v_permanent THEN 'permanent_error' ELSE 'transient_error' END,
         error_code = v_code
   WHERE a.organization_id = v_e.organization_id AND a.event_id = v_e.id
     AND a.replay_no = v_e.replay_count AND a.attempt_no = v_e.attempts AND a.finished_at IS NULL;
  IF v_permanent THEN
    v_status := 'failed';
  ELSIF v_e.attempts >= v_e.max_attempts THEN
    v_status := 'dead_lettered';
  ELSE
    v_status := 'retrying';
    v_next := now() + (ARRAY[interval '1 minute', interval '5 minutes', interval '15 minutes',
                             interval '1 hour', interval '4 hours'])[least(v_e.attempts, 5)];
  END IF;
  UPDATE public.inbound_events e
     SET status = v_status, claim_token = NULL, lease_expires_at = NULL,
         completed_at = CASE WHEN v_status = 'retrying' THEN NULL ELSE now() END,
         next_attempt_at = coalesce(v_next, e.next_attempt_at),
         last_error_code = v_code, updated_at = now()
   WHERE e.organization_id = v_e.organization_id AND e.id = v_e.id;
  IF v_status = 'dead_lettered' THEN
    INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                     target_id, details)
    VALUES (v_e.organization_id, NULL, 'integration.event_dead_lettered', 'inbound_event',
            v_e.id::text, jsonb_build_object('integrationId', v_e.integration_id,
                                             'errorCode', v_code));
  END IF;
  event_status := v_status::text; next_attempt_at := v_next;
  RETURN NEXT;
END $$;

-- ------------------------------------------------------------------- web-only functions

-- Final: credentials revoked, waiting events failed; the row stays for history.
CREATE FUNCTION app.integration_archive(p_org_id uuid, p_integration_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
BEGIN
  IF v_i.status = 'archived' THEN
    RAISE EXCEPTION 'The integration is already archived' USING ERRCODE = '23514';
  END IF;
  UPDATE public.integrations i SET status = 'archived', archived_at = now()
   WHERE i.organization_id = p_org_id AND i.id = p_integration_id;
  UPDATE public.integration_signing_secrets s
     SET status = 'revoked', revoked_at = now(), kms_key_arn = NULL, encrypted_data_key = NULL,
         iv = NULL, ciphertext = NULL, auth_tag = NULL
   WHERE s.organization_id = p_org_id AND s.integration_id = p_integration_id
     AND s.status <> 'revoked';
  UPDATE public.integration_api_clients c SET status = 'revoked', revoked_at = now()
   WHERE c.organization_id = p_org_id AND c.integration_id = p_integration_id
     AND c.status = 'active';
  UPDATE public.inbound_events e
     SET status = 'failed', completed_at = now(), last_error_code = 'integration_archived',
         updated_at = now()
   WHERE e.organization_id = p_org_id AND e.integration_id = p_integration_id
     AND e.status IN ('pending', 'retrying');
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id)
  VALUES (p_org_id, app.current_user_id(), 'integration.archived', 'integration',
          p_integration_id::text);
END $$;

CREATE FUNCTION app.integration_admin_replay(p_org_id uuid, p_event_id uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
BEGIN
  RETURN app.integration_replay_core(p_org_id, NULL, p_event_id, app.current_user_id(), 'web');
END $$;

-- ------------------------------------------------------------------------- grants
REVOKE ALL ON FUNCTION
  app.integration_enroll_core(uuid, uuid, uuid, uuid, uuid, text),
  app.integration_replay_core(uuid, uuid, uuid, uuid, text),
  app.processor_claimed_event(uuid, uuid),
  app.ingest_resolve_integration(text), app.ingest_active_signing_secrets(uuid),
  app.ingest_record_event(uuid, uuid, text, text, jsonb, text),
  app.processor_claim_events(integer), app.processor_handle_ping(uuid, uuid),
  app.processor_handle_enrollment_requested(uuid, uuid),
  app.processor_complete_event(uuid, uuid, jsonb),
  app.processor_fail_event(uuid, uuid, text, boolean),
  app.integration_archive(uuid, uuid), app.integration_admin_replay(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ingest_resolve_integration(text),
  app.ingest_active_signing_secrets(uuid),
  app.ingest_record_event(uuid, uuid, text, text, jsonb, text)
  TO credentialtrack_integration_ingest;
GRANT EXECUTE ON FUNCTION app.processor_claim_events(integer),
  app.processor_handle_ping(uuid, uuid), app.processor_handle_enrollment_requested(uuid, uuid),
  app.processor_complete_event(uuid, uuid, jsonb),
  app.processor_fail_event(uuid, uuid, text, boolean)
  TO credentialtrack_integration_processor;
GRANT EXECUTE ON FUNCTION app.integration_archive(uuid, uuid),
  app.integration_admin_replay(uuid, uuid)
  TO credentialtrack_app;

RESET ROLE;
