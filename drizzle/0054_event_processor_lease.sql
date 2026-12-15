-- =====================================================================================
-- Stage 13.5 - Event processor: lease checks on the real clock, one atomic T2 entry point.
--
-- 1. Lease ownership is checked with clock_timestamp() AFTER the event row lock is granted.
--    now() is the transaction START time: a transaction that began before its lease expired
--    and then waited (for a lock, or anything else) would still have passed the old check.
-- 2. processor_process_event(event, token) replaces processor_handle_ping,
--    processor_handle_enrollment_requested and processor_complete_event: ONE lock, ONE lease
--    check, the handler and the completion in the SAME statement of the SAME transaction.
--    The lease may run out while the lock is held: the expired-lease step (SKIP LOCKED) skips a
--    locked row, so the work still finishes safely. An event can no longer be marked succeeded
--    without its handler running in that same call.
-- 3. The handlers become internal (processor_run_ping, processor_run_enrollment): no role may
--    execute them; they take the row that processor_process_event has already locked.
-- 4. processor_fail_event: real-clock lease check (via processor_claimed_event), exactly one
--    event row and one attempt row updated, +-20 % jitter on the retry delay (design 11.2).
-- 5. processor_claim_events: real clock for expiry, due times and the new lease end;
--    integrationId in the dead-letter audit written for an expired lease (design 14.3).
-- 6. integration_enroll_core: optional p_event_id, written into the enrollment.created audit
--    entry (webhook only). Authorization, tenant checks and audit are otherwise unchanged.
--
-- Old functions are dropped with RESTRICT. Processor role allow-list afterwards (exactly 4):
-- processor_claim_events, processor_process_event, processor_fail_event,
-- processor_retention_cleanup. Same rules as 0048-0053: SECURITY DEFINER, owner
-- credentialtrack_rls, search_path pg_catalog, pg_temp, EXECUTE revoked from PUBLIC.
-- =====================================================================================
SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------- 1. lease check (internal)
CREATE OR REPLACE FUNCTION app.processor_claimed_event(p_event_id uuid, p_claim_token uuid)
  RETURNS public.inbound_events
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_e public.inbound_events;
BEGIN
  -- Lock first (this may wait). In READ COMMITTED the row returned is the NEWEST committed
  -- version, so a takeover that changed the token or status is always seen here.
  SELECT * INTO v_e FROM public.inbound_events e WHERE e.id = p_event_id FOR UPDATE;
  -- Then read the real clock: clock_timestamp() is the time NOW, after the lock was granted.
  IF NOT FOUND OR v_e.status <> 'processing' OR p_claim_token IS NULL
     OR v_e.claim_token IS DISTINCT FROM p_claim_token
     OR v_e.lease_expires_at IS NULL OR v_e.lease_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'claim_invalid' USING ERRCODE = '42501';
  END IF;
  RETURN v_e;
END $$;

-- ------------------------------------------- 6. enrollment core with the event id (internal)
DROP FUNCTION app.integration_enroll_core(uuid, uuid, uuid, uuid, uuid, text) RESTRICT;

-- Enrolls a learner for an integration (API and processor). A plain INSERT: the existing
-- enrollments guard trigger (learner active, cohort open, program not archived), foreign keys
-- and the open-enrollment unique index all apply. Already enrolled -> 'already_enrolled'.
-- p_event_id (processor only) is recorded in the audit entry; the API passes nothing.
CREATE FUNCTION app.integration_enroll_core(p_org_id uuid, p_integration_id uuid,
                                            p_acting_user_id uuid, p_cohort_id uuid,
                                            p_learner_id uuid, p_source text,
                                            p_event_id uuid DEFAULT NULL)
  RETURNS TABLE (enrollment_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_id uuid;
  v_details jsonb;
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
  v_details := jsonb_build_object('cohortId', p_cohort_id, 'userId', p_learner_id,
                                  'integrationId', p_integration_id, 'source', p_source);
  IF p_event_id IS NOT NULL THEN
    v_details := v_details || jsonb_build_object('eventId', p_event_id);
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, p_acting_user_id, 'enrollment.created', 'enrollment', v_id::text, v_details);
  enrollment_id := v_id; outcome := 'created'; RETURN NEXT;
END $$;

-- ------------------------------------------------------- 3. internal handlers (no grants)
-- Both take the event row that processor_process_event has locked and checked. The guard
-- re-checks the integration, organization, scope and acting member NOW (design 13.6/13.7);
-- tenant identity comes from the event and integration rows only, never from the payload.

-- ping: proves the integration is configured; changes nothing.
CREATE FUNCTION app.processor_run_ping(p_event public.inbound_events)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_i public.integrations;
BEGIN
  IF p_event.event_type <> 'ping' THEN
    RAISE EXCEPTION 'wrong_handler' USING ERRCODE = '22023';
  END IF;
  v_i := app.integration_guard(p_event.integration_id, NULL, NULL);
  IF v_i.organization_id IS DISTINCT FROM p_event.organization_id
     OR NOT ('ping' = ANY (v_i.allowed_event_types)) THEN
    RAISE EXCEPTION 'event_type_not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('result', 'pong');
END $$;

-- enrollment.requested {cohortId, learnerId}: runs as the acting member of the event's
-- integration in the event's organization (RLS context set for this transaction only).
CREATE FUNCTION app.processor_run_enrollment(p_event public.inbound_events)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_i public.integrations;
  v_cohort text;
  v_learner text;
  v_result record;
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF p_event.event_type <> 'enrollment.requested' THEN
    RAISE EXCEPTION 'wrong_handler' USING ERRCODE = '22023';
  END IF;
  v_i := app.integration_guard(p_event.integration_id, 'enrollments.write', NULL);
  IF v_i.organization_id IS DISTINCT FROM p_event.organization_id
     OR NOT ('enrollment.requested' = ANY (v_i.allowed_event_types)) THEN
    RAISE EXCEPTION 'event_type_not_allowed' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_event.payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid_payload' USING ERRCODE = '22023';
  END IF;
  v_cohort := p_event.payload ->> 'cohortId';
  v_learner := p_event.payload ->> 'learnerId';
  IF v_cohort IS NULL OR v_learner IS NULL
     OR v_cohort !~ c_uuid OR v_learner !~ c_uuid THEN
    RAISE EXCEPTION 'invalid_payload' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.user_id', v_i.acting_user_id::text, true),
          set_config('app.org_id', v_i.organization_id::text, true);
  SELECT * INTO v_result FROM app.integration_enroll_core(
    v_i.organization_id, v_i.id, v_i.acting_user_id, v_cohort::uuid, v_learner::uuid, 'webhook',
    p_event.id);
  RETURN jsonb_build_object('enrollmentId', v_result.enrollment_id, 'outcome', v_result.outcome);
END $$;

-- ------------------------------------------------- 2. the single T2 entry point (processor)
CREATE FUNCTION app.processor_process_event(p_event_id uuid, p_claim_token uuid)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  -- One lock and one real-clock lease check. The lock is held until COMMIT or ROLLBACK.
  v_e public.inbound_events := app.processor_claimed_event(p_event_id, p_claim_token);
  v_result jsonb;
  v_rows integer;
BEGIN
  CASE v_e.event_type
    WHEN 'ping' THEN v_result := app.processor_run_ping(v_e);
    WHEN 'enrollment.requested' THEN v_result := app.processor_run_enrollment(v_e);
    ELSE RAISE EXCEPTION 'unknown_event_type' USING ERRCODE = '22023';
  END CASE;
  -- Completion in the same transaction as the handler: both commit, or neither does.
  UPDATE public.inbound_events e
     SET status = 'succeeded', claim_token = NULL, lease_expires_at = NULL,
         completed_at = clock_timestamp(), last_error_code = NULL, result_ref = v_result,
         updated_at = clock_timestamp()
   WHERE e.organization_id = v_e.organization_id AND e.id = v_e.id
     AND e.status = 'processing' AND e.claim_token = p_claim_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'completion_mismatch' USING ERRCODE = 'XX000';
  END IF;
  UPDATE public.inbound_event_attempts a
     SET finished_at = clock_timestamp(), outcome = 'succeeded'
   WHERE a.organization_id = v_e.organization_id AND a.event_id = v_e.id
     AND a.replay_no = v_e.replay_count AND a.attempt_no = v_e.attempts
     AND a.finished_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'completion_mismatch' USING ERRCODE = 'XX000';
  END IF;
  RETURN v_result;
END $$;

-- ---------------------------------------------------------------- 4. T3 failure (processor)
-- Permanent -> failed; out of attempts -> dead_lettered (audited); otherwise retrying after
-- 1 m, 5 m, 15 m, 1 h, 4 h, each +-20 %. An archived integration fails permanently. A stale
-- worker (lease expired, or a newer claim) is refused by processor_claimed_event.
CREATE OR REPLACE FUNCTION app.processor_fail_event(p_event_id uuid, p_claim_token uuid,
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
  v_now timestamptz := clock_timestamp();
  v_rows integer;
BEGIN
  IF EXISTS (SELECT 1 FROM public.integrations i
              WHERE i.organization_id = v_e.organization_id AND i.id = v_e.integration_id
                AND i.status = 'archived') THEN
    v_permanent := true;
    v_code := 'integration_archived';
  END IF;
  UPDATE public.inbound_event_attempts a
     SET finished_at = v_now,
         outcome = CASE WHEN v_permanent THEN 'permanent_error' ELSE 'transient_error' END,
         error_code = v_code
   WHERE a.organization_id = v_e.organization_id AND a.event_id = v_e.id
     AND a.replay_no = v_e.replay_count AND a.attempt_no = v_e.attempts AND a.finished_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'completion_mismatch' USING ERRCODE = 'XX000';
  END IF;
  IF v_permanent THEN
    v_status := 'failed';
  ELSIF v_e.attempts >= v_e.max_attempts THEN
    v_status := 'dead_lettered';
  ELSE
    v_status := 'retrying';
    v_next := v_now + (ARRAY[interval '1 minute', interval '5 minutes', interval '15 minutes',
                             interval '1 hour', interval '4 hours'])[least(v_e.attempts, 5)]
                      * (0.8 + random() * 0.4);
  END IF;
  UPDATE public.inbound_events e
     SET status = v_status, claim_token = NULL, lease_expires_at = NULL,
         completed_at = CASE WHEN v_status = 'retrying' THEN NULL ELSE v_now END,
         next_attempt_at = coalesce(v_next, e.next_attempt_at),
         last_error_code = v_code, updated_at = v_now
   WHERE e.organization_id = v_e.organization_id AND e.id = v_e.id
     AND e.status = 'processing' AND e.claim_token = p_claim_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'completion_mismatch' USING ERRCODE = 'XX000';
  END IF;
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

-- -------------------------------------------------------------------- 5. T1 claim (processor)
-- Claims up to p_limit (1-50) due events of active integrations with a 10-minute lease.
-- Expired leases are recorded first (attempt outcome lease_expired), then retried or
-- dead-lettered. The payload is NOT returned. All times are the real clock.
CREATE OR REPLACE FUNCTION app.processor_claim_events(p_limit integer)
  RETURNS TABLE (event_id uuid, claim_token uuid, event_type text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
  r record;
  v_token uuid;
  v_now timestamptz := clock_timestamp();
BEGIN
  FOR r IN
    SELECT e.organization_id, e.id, e.integration_id, e.attempts, e.max_attempts,
           e.replay_count
      FROM public.inbound_events e
     WHERE e.status = 'processing' AND e.lease_expires_at <= v_now
     ORDER BY e.lease_expires_at
     LIMIT 100
       FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.inbound_event_attempts a
       SET finished_at = v_now, outcome = 'lease_expired', error_code = 'lease_expired'
     WHERE a.organization_id = r.organization_id AND a.event_id = r.id
       AND a.replay_no = r.replay_count AND a.attempt_no = r.attempts AND a.finished_at IS NULL;
    IF r.attempts >= r.max_attempts THEN
      UPDATE public.inbound_events e
         SET status = 'dead_lettered', claim_token = NULL, lease_expires_at = NULL,
             completed_at = v_now, last_error_code = 'lease_expired', updated_at = v_now
       WHERE e.organization_id = r.organization_id AND e.id = r.id;
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      VALUES (r.organization_id, NULL, 'integration.event_dead_lettered', 'inbound_event',
              r.id::text, jsonb_build_object('integrationId', r.integration_id,
                                             'errorCode', 'lease_expired'));
    ELSE
      UPDATE public.inbound_events e
         SET status = 'retrying', claim_token = NULL, lease_expires_at = NULL,
             next_attempt_at = v_now, last_error_code = 'lease_expired', updated_at = v_now
       WHERE e.organization_id = r.organization_id AND e.id = r.id;
    END IF;
  END LOOP;

  FOR r IN
    SELECT e.organization_id, e.id, e.event_type, e.attempts, e.replay_count
      FROM public.inbound_events e
      JOIN public.integrations i
        ON i.organization_id = e.organization_id AND i.id = e.integration_id
      JOIN public.organizations o ON o.id = e.organization_id
     WHERE e.status IN ('pending', 'retrying') AND e.next_attempt_at <= v_now
       AND i.status = 'active' AND o.status = 'active'
     ORDER BY e.next_attempt_at, e.received_at
     LIMIT v_limit
       FOR UPDATE OF e SKIP LOCKED
  LOOP
    v_token := gen_random_uuid();
    UPDATE public.inbound_events e
       SET status = 'processing', claim_token = v_token,
           lease_expires_at = clock_timestamp() + interval '10 minutes',
           attempts = e.attempts + 1, updated_at = clock_timestamp()
     WHERE e.organization_id = r.organization_id AND e.id = r.id;
    INSERT INTO public.inbound_event_attempts (organization_id, event_id, attempt_no, replay_no)
    VALUES (r.organization_id, r.id, r.attempts + 1, r.replay_count);
    event_id := r.id; claim_token := v_token; event_type := r.event_type;
    RETURN NEXT;
  END LOOP;
END $$;

-- -------------------------------------------------------------- old T2 functions (dropped)
DROP FUNCTION app.processor_handle_ping(uuid, uuid) RESTRICT;
DROP FUNCTION app.processor_handle_enrollment_requested(uuid, uuid) RESTRICT;
DROP FUNCTION app.processor_complete_event(uuid, uuid, jsonb) RESTRICT;

-- ------------------------------------------------------------------------------- grants
REVOKE ALL ON FUNCTION
  app.integration_enroll_core(uuid, uuid, uuid, uuid, uuid, text, uuid),
  app.processor_run_ping(public.inbound_events),
  app.processor_run_enrollment(public.inbound_events),
  app.processor_process_event(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.processor_process_event(uuid, uuid)
  TO credentialtrack_integration_processor;

RESET ROLE;
