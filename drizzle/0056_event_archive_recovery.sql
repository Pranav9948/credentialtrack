-- =====================================================================================
-- Stage 13 - no event stays unfinished under an archived integration.
--
-- integration_archive ends the pending and retrying events; an event that a worker holds
-- (processing) is left to that worker. Such an event could go back to retrying afterwards:
--   a. the worker crashed, and the expired-lease step of processor_claim_events did not look at
--      the integration;
--   b. processor_fail_event or the expired-lease step ran at the same moment as the archive, and
--      neither transaction saw the other one's uncommitted change.
-- Only events of ACTIVE integrations are claimed, so the event then stayed retrying for ever:
-- never processed, never finished, its payload never purged.
--
-- processor_claim_events (runs every minute) now ends every pending or retrying event of an
-- archived integration: failed / integration_archived, the state integration_archive gives
-- (design 11.1 and 13). This covers a. and every order of b.: an event missed by one run is
-- ended by the next.
--
-- It never waits for an integration. Recovering and claiming an event in one call updates the
-- row twice, and PostgreSQL then checks the foreign key again (KEY SHARE on the integration):
-- one administrator's open change held up the queue of every organization. The expired-lease
-- step now takes that lock first with SKIP LOCKED; an integration that is being changed is
-- handled by the next run.
--
-- The lost attempt stays recorded as lease_expired. The last attempt of an archived integration
-- is failed, not dead_lettered (as in processor_fail_event).
--
-- No new audit entry: the archive itself is audited (integration.archived), as for the events
-- it ends directly. The claiming step is unchanged. Replaced in place (same signature): owner
-- credentialtrack_rls, SECURITY DEFINER, search_path and grants stay; nothing is dropped.
-- =====================================================================================
SET ROLE credentialtrack_rls;

-- Claims up to p_limit (1-50) due events of active integrations with a 10-minute lease.
-- Before that: 1. expired leases are recorded (attempt outcome lease_expired), then retried or
-- dead-lettered; 2. waiting events of archived integrations are ended. The payload is NOT
-- returned. All times are the real clock.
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
           e.replay_count, i.status AS integration_status
      FROM public.inbound_events e
      JOIN public.integrations i
        ON i.organization_id = e.organization_id AND i.id = e.integration_id
     WHERE e.status = 'processing' AND e.lease_expires_at <= v_now
     ORDER BY e.lease_expires_at
     LIMIT 100
       FOR KEY SHARE OF i SKIP LOCKED
       FOR UPDATE OF e SKIP LOCKED
  LOOP
    UPDATE public.inbound_event_attempts a
       SET finished_at = v_now, outcome = 'lease_expired', error_code = 'lease_expired'
     WHERE a.organization_id = r.organization_id AND a.event_id = r.id
       AND a.replay_no = r.replay_count AND a.attempt_no = r.attempts AND a.finished_at IS NULL;
    -- Archived: not dead-lettered, also on the last attempt; step 2 ends the event.
    IF r.attempts >= r.max_attempts AND r.integration_status <> 'archived' THEN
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

  -- Step 2: waiting events of an archived integration can never be claimed: end them, as
  -- integration_archive does. Archiving is final, so no lock on the integration is needed.
  UPDATE public.inbound_events e
     SET status = 'failed', completed_at = v_now, last_error_code = 'integration_archived',
         updated_at = v_now
   WHERE e.id IN (SELECT x.id
                    FROM public.inbound_events x
                    JOIN public.integrations i
                      ON i.organization_id = x.organization_id AND i.id = x.integration_id
                   WHERE x.status IN ('pending', 'retrying') AND i.status = 'archived'
                   LIMIT 100
                     FOR UPDATE OF x SKIP LOCKED)
     AND e.status IN ('pending', 'retrying');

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

RESET ROLE;
