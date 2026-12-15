CREATE INDEX "inbound_events_received_idx" ON "inbound_events" USING btree ("organization_id","received_at","id");--> statement-breakpoint
-- =====================================================================================
-- Stage 13.6 Gate 1 - safe event replay (docs/stage-13.6-implementation-plan.md, 6.2).
--
-- 1. integration_replay_core (used by integration_admin_replay and api_replay_event):
--    a. The integration is locked (FOR SHARE) before the event. Before, its status was read
--       without a lock: a replay during an uncommitted archive left the event pending under an
--       archived integration, where it is never processed, never finished and never purged.
--       Lock order integration -> event, the same as integration_archive: no deadlock.
--    b. integration_guard runs at replay time: integration and organization active, the scope
--       of the event type still granted, the acting member still valid; the event type must
--       still be allowed. A replay that can only fail is refused at once, not by the processor.
--    c. The event is read again under its row lock: status, payload and replay limit are
--       decided on the newest committed version, so concurrent replays cannot pass twice.
-- 2. processor_retention_cleanup: the status and age conditions are repeated on the rows that
--    are changed. Before, they were checked only in the sub-select: a clean-up that waited for
--    a replay still removed the payload of the event that had just become pending.
-- 3. The index above: all events of an organization, newest first (event list, Gate 2).
--
-- Both functions are replaced in place (same signature): owner credentialtrack_rls, SECURITY
-- DEFINER, search_path and grants stay as they are; nothing is dropped. The refusals of
-- integration_guard use 42501 (integration_inactive was 23514 here before).
-- =====================================================================================
SET ROLE credentialtrack_rls;

-- Puts a failed or dead-lettered event back in the queue (web admin or API replay).
-- p_integration_id NULL = any integration of the organization (web); otherwise only that one.
CREATE OR REPLACE FUNCTION app.integration_replay_core(p_org_id uuid, p_integration_id uuid,
                                                       p_event_id uuid, p_actor_user_id uuid,
                                                       p_source text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_integration_id uuid;
  v_event_type text;
  v_scope text;
  v_i public.integrations;
  v_e public.inbound_events;
  v_rows integer;
BEGIN
  -- Which integration (and event type)? Both never change, so no lock is needed yet.
  SELECT e.integration_id, e.event_type INTO v_integration_id, v_event_type
    FROM public.inbound_events e
   WHERE e.organization_id = p_org_id AND e.id = p_event_id
     AND (p_integration_id IS NULL OR e.integration_id = p_integration_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'event_not_found' USING ERRCODE = 'P0002';
  END IF;

  -- The scope each handler needs (processor_run_ping / processor_run_enrollment, 0054).
  CASE v_event_type
    WHEN 'ping' THEN v_scope := NULL;
    WHEN 'enrollment.requested' THEN v_scope := 'enrollments.write';
    ELSE RAISE EXCEPTION 'unknown_event_type' USING ERRCODE = '22023';
  END CASE;

  -- Lock 1: the integration (FOR SHARE, inside the guard). A running archive, disable, reassign
  -- or scope change is waited for; a later one waits for this transaction.
  v_i := app.integration_guard(v_integration_id, v_scope, NULL);
  IF v_i.organization_id IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'event_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (v_event_type = ANY (v_i.allowed_event_types)) THEN
    RAISE EXCEPTION 'event_type_not_allowed' USING ERRCODE = '42501';
  END IF;

  -- Lock 2: the event. After waiting, this is the newest committed version.
  SELECT * INTO v_e FROM public.inbound_events e
   WHERE e.organization_id = p_org_id AND e.id = p_event_id
     AND e.integration_id = v_integration_id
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

  UPDATE public.inbound_events e
     SET status = 'pending', attempts = 0, replay_count = v_e.replay_count + 1,
         next_attempt_at = clock_timestamp(), last_error_code = NULL, completed_at = NULL,
         result_ref = NULL, updated_at = clock_timestamp()
   WHERE e.organization_id = p_org_id AND e.id = p_event_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'replay_mismatch' USING ERRCODE = 'XX000';
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, p_actor_user_id, 'integration.event_replayed', 'inbound_event',
          p_event_id::text,
          jsonb_build_object('integrationId', v_integration_id, 'source', p_source,
                             'replayNo', v_e.replay_count + 1));
  RETURN 'pending';
END $$;

-- Hourly system job (no tenant context; bounded batches): purge payloads 30 days after the
-- final state, delete events 180 days after it, drop expired idempotency keys, and revoke
-- signing secrets whose 7-day overlap has ended. The conditions are repeated outside the
-- sub-selects: after waiting for a row lock PostgreSQL re-checks only those.
CREATE OR REPLACE FUNCTION app.processor_retention_cleanup() RETURNS jsonb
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
                   LIMIT 5000)
     AND e.status IN ('succeeded', 'failed', 'dead_lettered')
     AND e.completed_at < now() - interval '30 days' AND e.payload IS NOT NULL;
  GET DIAGNOSTICS v_purged = ROW_COUNT;
  DELETE FROM public.inbound_events e
   WHERE e.id IN (SELECT x.id FROM public.inbound_events x
                   WHERE x.status IN ('succeeded', 'failed', 'dead_lettered')
                     AND x.completed_at < now() - interval '180 days'
                   LIMIT 5000)
     AND e.status IN ('succeeded', 'failed', 'dead_lettered')
     AND e.completed_at < now() - interval '180 days';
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

RESET ROLE;
