CREATE TABLE "integration_api_secret_ops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"api_client_id" uuid NOT NULL,
	"cognito_client_id" text NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"outcome" text,
	"known_secret_ids" text[] NOT NULL,
	"secret_id" text,
	"attempts" smallint DEFAULT 1 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error_code" text,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"requested_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "integration_api_secret_ops_kind" CHECK ("integration_api_secret_ops"."kind" IN ('add', 'delete')),
	CONSTRAINT "integration_api_secret_ops_state" CHECK ("integration_api_secret_ops"."state" IN ('pending', 'needs_attention', 'done')),
	CONSTRAINT "integration_api_secret_ops_client_id_format" CHECK ("integration_api_secret_ops"."cognito_client_id" ~ '^[A-Za-z0-9_+]{1,128}$'),
	CONSTRAINT "integration_api_secret_ops_known_ids" CHECK (cardinality("integration_api_secret_ops"."known_secret_ids") BETWEEN 1 AND 2
       AND array_to_string("integration_api_secret_ops"."known_secret_ids", ',', '') ~ CASE cardinality("integration_api_secret_ops"."known_secret_ids") WHEN 1 THEN '^[A-Za-z0-9_+=:.-]{1,128}$' ELSE '^[A-Za-z0-9_+=:.-]{1,128},[A-Za-z0-9_+=:.-]{1,128}$' END),
	CONSTRAINT "integration_api_secret_ops_secret_id_format" CHECK ("integration_api_secret_ops"."secret_id" IS NULL OR "integration_api_secret_ops"."secret_id" ~ '^[A-Za-z0-9_+=:.-]{1,128}$'),
	CONSTRAINT "integration_api_secret_ops_kind_fields" CHECK (("integration_api_secret_ops"."kind" = 'delete' AND "integration_api_secret_ops"."secret_id" IS NOT NULL)
       OR ("integration_api_secret_ops"."kind" = 'add' AND ("integration_api_secret_ops"."secret_id" IS NULL) = ("integration_api_secret_ops"."outcome" IS DISTINCT FROM 'added'))),
	CONSTRAINT "integration_api_secret_ops_attempts" CHECK ("integration_api_secret_ops"."attempts" BETWEEN 0 AND 10),
	CONSTRAINT "integration_api_secret_ops_lease" CHECK (("integration_api_secret_ops"."lease_token" IS NULL) = ("integration_api_secret_ops"."lease_expires_at" IS NULL)
       AND ("integration_api_secret_ops"."lease_token" IS NULL OR "integration_api_secret_ops"."state" = 'pending')),
	CONSTRAINT "integration_api_secret_ops_lifecycle" CHECK (("integration_api_secret_ops"."state" = 'done' AND "integration_api_secret_ops"."completed_at" IS NOT NULL
            AND (("integration_api_secret_ops"."kind" = 'add' AND "integration_api_secret_ops"."outcome" IN ('added', 'reverted', 'client_revoked'))
              OR ("integration_api_secret_ops"."kind" = 'delete'
                  AND "integration_api_secret_ops"."outcome" IN ('deleted', 'already_gone', 'not_deleted', 'client_revoked'))))
       OR ("integration_api_secret_ops"."state" <> 'done' AND "integration_api_secret_ops"."completed_at" IS NULL AND "integration_api_secret_ops"."outcome" IS NULL)),
	CONSTRAINT "integration_api_secret_ops_error_code" CHECK ("integration_api_secret_ops"."last_error_code" IS NULL OR "integration_api_secret_ops"."last_error_code" ~ '^[a-z][a-z0-9_]{0,63}$')
);
--> statement-breakpoint
ALTER TABLE "integration_api_secret_ops" ADD CONSTRAINT "integration_api_secret_ops_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_api_secret_ops" ADD CONSTRAINT "integration_api_secret_ops_integration_fk" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_api_secret_ops" ADD CONSTRAINT "integration_api_secret_ops_api_client_fk" FOREIGN KEY ("api_client_id") REFERENCES "public"."integration_api_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_api_secret_ops_integration_idx" ON "integration_api_secret_ops" USING btree ("organization_id","integration_id");--> statement-breakpoint
CREATE INDEX "integration_api_secret_ops_api_client_idx" ON "integration_api_secret_ops" USING btree ("api_client_id");--> statement-breakpoint
CREATE INDEX "integration_api_secret_ops_requested_by_idx" ON "integration_api_secret_ops" USING btree ("requested_by_user_id");--> statement-breakpoint
CREATE INDEX "integration_api_secret_ops_due_idx" ON "integration_api_secret_ops" USING btree ("next_attempt_at") WHERE "integration_api_secret_ops"."state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "integration_api_secret_ops_open_key" ON "integration_api_secret_ops" USING btree ("api_client_id") WHERE "integration_api_secret_ops"."state" <> 'done';--> statement-breakpoint
-- =====================================================================================
-- Stage 13.2 follow-up - durable API client-secret rotation (docs/stage-13.2-rotation-
-- recovery-proposal.md Section 5). Every Cognito secret change is RECORDED (with its
-- "requested" audit entry) before Cognito is called, and FINISHED (with its completion audit
-- entry, same transaction) afterwards. Cognito calls never run inside a database transaction.
-- A recovery runner completes or reverts unfinished operations from Cognito's facts.
-- Web app (credentialtrack_app) only:
--   app.integration_api_secret_op_begin / _finish / _fail / _retry / _list,
--   app.integration_api_secret_ops_claim
-- Internal: app.integration_api_secret_recorded_ids (secret IDs recorded by completed adds).
-- Only Cognito secret IDs are stored, never values. Rules as in 0048/0051 (SECURITY DEFINER,
-- owner credentialtrack_rls, search_path pg_catalog, pg_temp, REVOKE FROM PUBLIC, EXECUTE for
-- exactly one role, Owner/Admin + organization checked first, every query filters by
-- organization).
-- =====================================================================================
REVOKE ALL ON public.integration_api_secret_ops FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.integration_api_secret_ops TO credentialtrack_rls;

ALTER TABLE public.integration_api_secret_ops ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_api_secret_ops FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_helper_all ON public.integration_api_secret_ops AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

CREATE TRIGGER integration_api_secret_ops_created_at BEFORE INSERT OR UPDATE
  ON public.integration_api_secret_ops FOR EACH ROW EXECUTE FUNCTION app.set_created_at();

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------- internal helper
-- Secret IDs RECORDED for a client: added by a completed 'add' and not removed by a completed
-- 'delete'. The recovery runner never deletes these.
CREATE FUNCTION app.integration_api_secret_recorded_ids(p_api_client_id uuid)
  RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(array_agg(a.secret_id ORDER BY a.secret_id), '{}'::text[])
      FROM public.integration_api_secret_ops a
     WHERE a.api_client_id = p_api_client_id AND a.kind = 'add' AND a.state = 'done'
       AND a.outcome = 'added'
       AND NOT EXISTS (SELECT 1 FROM public.integration_api_secret_ops d
                        WHERE d.api_client_id = a.api_client_id AND d.kind = 'delete'
                          AND d.state = 'done' AND d.outcome IN ('deleted', 'already_gone')
                          AND d.secret_id = a.secret_id) $$;

-- --------------------------------------------------------------------------- begin
-- Records a secret change BEFORE Cognito is called; the caller (the request) holds a 2-minute
-- lease. p_current_secret_ids = the client's secret IDs as Cognito listed them just before.
CREATE FUNCTION app.integration_api_secret_op_begin(p_org_id uuid, p_integration_id uuid,
                                                    p_cognito_client_id text, p_kind text,
                                                    p_current_secret_ids text[],
                                                    p_target_secret_id text)
  RETURNS TABLE (op_id uuid, lease_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
  v_client public.integration_api_clients;
  v_ids text[];
  v_id uuid;
  v_lease uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF v_i.status = 'archived' THEN
    RAISE EXCEPTION 'Archived integrations cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('add', 'delete') THEN
    RAISE EXCEPTION 'invalid_kind' USING ERRCODE = '22023';
  END IF;
  -- The client row is locked: secret changes of one client run strictly one after the other.
  SELECT * INTO v_client FROM public.integration_api_clients c
   WHERE c.organization_id = p_org_id AND c.integration_id = p_integration_id
     AND c.cognito_client_id = p_cognito_client_id AND c.status = 'active'
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'API client not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_ids FROM unnest(p_current_secret_ids) AS x;
  IF v_ids IS NULL OR array_position(v_ids, NULL) IS NOT NULL
     OR cardinality(v_ids) <> cardinality(p_current_secret_ids)
     OR cardinality(v_ids) NOT BETWEEN 1 AND 2
     OR EXISTS (SELECT 1 FROM unnest(v_ids) AS x WHERE x !~ '^[A-Za-z0-9_+=:.-]{1,128}$') THEN
    RAISE EXCEPTION 'invalid_secret_ids' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.integration_api_secret_ops o
              WHERE o.organization_id = p_org_id AND o.api_client_id = v_client.id
                AND o.state <> 'done') THEN
    RAISE EXCEPTION 'Another secret change for this API client is in progress'
      USING ERRCODE = '23514';
  END IF;
  -- Every recorded secret must be in the list (otherwise the list is stale).
  IF NOT (app.integration_api_secret_recorded_ids(v_client.id) <@ v_ids) THEN
    RAISE EXCEPTION 'The secret list is out of date' USING ERRCODE = '23514';
  END IF;
  IF p_kind = 'add' THEN
    IF p_target_secret_id IS NOT NULL THEN
      RAISE EXCEPTION 'invalid_target' USING ERRCODE = '22023';
    END IF;
    IF cardinality(v_ids) >= 2 THEN
      RAISE EXCEPTION 'Two client secrets exist already: finish the rotation first'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    IF p_target_secret_id IS NULL OR NOT (p_target_secret_id = ANY (v_ids)) THEN
      RAISE EXCEPTION 'Client secret not found' USING ERRCODE = 'P0002';
    END IF;
    IF cardinality(v_ids) < 2 THEN
      RAISE EXCEPTION 'The last client secret cannot be deleted' USING ERRCODE = '23514';
    END IF;
  END IF;

  INSERT INTO public.integration_api_secret_ops (organization_id, integration_id, api_client_id,
         cognito_client_id, kind, known_secret_ids, secret_id, attempts, next_attempt_at,
         lease_token, lease_expires_at, requested_by_user_id)
  VALUES (p_org_id, p_integration_id, v_client.id, v_client.cognito_client_id, p_kind, v_ids,
          CASE WHEN p_kind = 'delete' THEN p_target_secret_id END, 1,
          now() + interval '2 minutes', v_lease, now() + interval '2 minutes',
          app.current_user_id())
  RETURNING id INTO v_id;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(),
          CASE WHEN p_kind = 'add' THEN 'integration.api_secret_rotation_started'
               ELSE 'integration.api_secret_deletion_requested' END,
          'integration', p_integration_id::text,
          jsonb_strip_nulls(jsonb_build_object(
            'apiClientId', v_client.id, 'operationId', v_id,
            'secretId', CASE WHEN p_kind = 'delete' THEN p_target_secret_id END)));

  op_id := v_id;
  lease_token := v_lease;
  RETURN NEXT;
END $$;

-- -------------------------------------------------------------------------- finish
-- Marks the operation done and writes its completion audit entry in the same transaction.
-- Needs the holder's unexpired lease. Repeating the same outcome is a no-op.
--   add:    added (p_secret_id = the new secret's ID) | reverted
--   delete: deleted | already_gone | not_deleted
CREATE FUNCTION app.integration_api_secret_op_finish(p_org_id uuid, p_op_id uuid,
                                                     p_lease_token uuid, p_outcome text,
                                                     p_secret_id text, p_recovered boolean)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_op public.integration_api_secret_ops;
  v_details jsonb;
BEGIN
  SELECT * INTO v_op FROM public.integration_api_secret_ops o
   WHERE o.organization_id = p_org_id AND o.id = p_op_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Secret change not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_op.state = 'done' THEN
    IF v_op.outcome = p_outcome
       AND (p_outcome <> 'added' OR v_op.secret_id = p_secret_id) THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'secret_op_lease_invalid' USING ERRCODE = '42501';
  END IF;
  IF v_op.lease_token IS DISTINCT FROM p_lease_token OR v_op.lease_expires_at <= now() THEN
    RAISE EXCEPTION 'secret_op_lease_invalid' USING ERRCODE = '42501';
  END IF;
  IF p_outcome IS NULL
     OR NOT ((v_op.kind = 'add' AND p_outcome IN ('added', 'reverted'))
          OR (v_op.kind = 'delete' AND p_outcome IN ('deleted', 'already_gone', 'not_deleted'))) THEN
    RAISE EXCEPTION 'invalid_outcome' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'added' THEN
    IF p_secret_id IS NULL OR p_secret_id !~ '^[A-Za-z0-9_+=:.-]{1,128}$'
       OR p_secret_id = ANY (v_op.known_secret_ids) THEN
      RAISE EXCEPTION 'invalid_secret_id' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.integration_api_clients c
                    WHERE c.organization_id = p_org_id AND c.id = v_op.api_client_id
                      AND c.status = 'active') THEN
      RAISE EXCEPTION 'API client not found' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  UPDATE public.integration_api_secret_ops o
     SET state = 'done', outcome = p_outcome, completed_at = now(), lease_token = NULL,
         lease_expires_at = NULL, last_error_code = NULL,
         secret_id = CASE WHEN o.kind = 'add' THEN
                       CASE WHEN p_outcome = 'added' THEN p_secret_id END
                     ELSE o.secret_id END
   WHERE o.organization_id = p_org_id AND o.id = v_op.id;

  v_details := jsonb_build_object('apiClientId', v_op.api_client_id, 'operationId', v_op.id,
                                  'recovered', coalesce(p_recovered, false));
  IF p_outcome = 'added' THEN
    v_details := v_details || jsonb_build_object('phase', 'secret_added', 'secretId', p_secret_id);
  ELSIF p_outcome IN ('deleted', 'already_gone') THEN
    v_details := v_details || jsonb_build_object('phase', 'old_secret_deleted',
                                                 'secretId', v_op.secret_id, 'result', p_outcome);
  ELSIF p_outcome = 'not_deleted' THEN
    v_details := v_details || jsonb_build_object('secretId', v_op.secret_id,
                                                 'reason', 'last_secret');
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(),
          CASE p_outcome WHEN 'reverted' THEN 'integration.api_secret_rotation_reverted'
                         WHEN 'not_deleted' THEN 'integration.api_secret_deletion_cancelled'
                         ELSE 'integration.api_secret_rotated' END,
          'integration', v_op.integration_id::text, v_details);
END $$;

-- ---------------------------------------------------------------------------- fail
-- Releases the lease with backoff (1m, 5m, 15m, 1h, then 6h); needs_attention at 10 attempts.
CREATE FUNCTION app.integration_api_secret_op_fail(p_org_id uuid, p_op_id uuid,
                                                   p_lease_token uuid, p_error_code text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_code text := CASE WHEN p_error_code ~ '^[a-z][a-z0-9_]{0,63}$' THEN p_error_code
                      ELSE 'unknown_error' END;
  v_state text;
BEGIN
  UPDATE public.integration_api_secret_ops o
     SET state = CASE WHEN o.attempts >= 10 THEN 'needs_attention' ELSE 'pending' END,
         next_attempt_at = now() + CASE o.attempts
                                     WHEN 1 THEN interval '1 minute'
                                     WHEN 2 THEN interval '5 minutes'
                                     WHEN 3 THEN interval '15 minutes'
                                     WHEN 4 THEN interval '1 hour'
                                     ELSE interval '6 hours' END,
         last_error_code = v_code, lease_token = NULL, lease_expires_at = NULL
   WHERE o.organization_id = p_org_id AND o.id = p_op_id AND o.state = 'pending'
     AND o.lease_token = p_lease_token AND o.lease_expires_at > now()
  RETURNING o.state INTO v_state;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'secret_op_lease_invalid' USING ERRCODE = '42501';
  END IF;
  RETURN v_state;
END $$;

-- --------------------------------------------------------------------------- claim
-- The recovery runner (web app now, the 13.8 worker later) for ONE organization:
--  1. closes unfinished operations of revoked clients (the whole client is deleted by 0051);
--  2. marks expired leases at 10 attempts as needs_attention;
--  3. leases due operations (never one whose lease is still held, e.g. by the request).
-- protected_secret_ids = the IDs that existed at begin + every recorded secret: the runner
-- must never delete one of these.
CREATE FUNCTION app.integration_api_secret_ops_claim(p_org_id uuid, p_limit integer)
  RETURNS TABLE (op_id uuid, integration_id uuid, cognito_client_id text, kind text,
                 secret_id text, protected_secret_ids text[], lease_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 25);
  r record;
BEGIN
  FOR r IN
    UPDATE public.integration_api_secret_ops o
       SET state = 'done', outcome = 'client_revoked', completed_at = now(),
           lease_token = NULL, lease_expires_at = NULL,
           secret_id = CASE WHEN o.kind = 'add' THEN NULL ELSE o.secret_id END
      FROM public.integration_api_clients c
     WHERE o.organization_id = p_org_id AND o.state <> 'done'
       AND c.id = o.api_client_id AND c.status <> 'active'
       AND (o.lease_token IS NULL OR o.lease_expires_at <= now())
    RETURNING o.id AS op, o.integration_id AS integ, o.api_client_id AS client
  LOOP
    INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                     target_id, details)
    VALUES (p_org_id, app.current_user_id(), 'integration.api_secret_operation_closed',
            'integration', r.integ::text,
            jsonb_build_object('apiClientId', r.client, 'operationId', r.op,
                               'reason', 'client_revoked'));
  END LOOP;

  UPDATE public.integration_api_secret_ops o
     SET state = 'needs_attention', lease_token = NULL, lease_expires_at = NULL,
         last_error_code = 'lease_expired'
   WHERE o.organization_id = p_org_id AND o.state = 'pending' AND o.attempts >= 10
     AND o.lease_token IS NOT NULL AND o.lease_expires_at <= now();

  RETURN QUERY
    UPDATE public.integration_api_secret_ops t
       SET lease_token = pg_catalog.gen_random_uuid(),
           lease_expires_at = now() + interval '2 minutes',
           next_attempt_at = now() + interval '2 minutes',
           attempts = t.attempts + 1
     WHERE t.id IN (
             SELECT d.id FROM public.integration_api_secret_ops d
              WHERE d.organization_id = p_org_id AND d.state = 'pending' AND d.attempts < 10
                AND d.next_attempt_at <= now()
                AND (d.lease_token IS NULL OR d.lease_expires_at <= now())
              ORDER BY d.next_attempt_at, d.id
              LIMIT v_limit
              FOR UPDATE SKIP LOCKED)
       AND t.organization_id = p_org_id
    RETURNING t.id, t.integration_id, t.cognito_client_id, t.kind, t.secret_id,
              ARRAY(SELECT DISTINCT x
                      FROM unnest(t.known_secret_ids
                                  || app.integration_api_secret_recorded_ids(t.api_client_id)) AS x
                     ORDER BY x),
              t.lease_token;
END $$;

-- --------------------------------------------------------------------------- retry
CREATE FUNCTION app.integration_api_secret_op_retry(p_org_id uuid, p_op_id uuid)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
BEGIN
  UPDATE public.integration_api_secret_ops o
     SET state = 'pending', attempts = 0, next_attempt_at = now(), last_error_code = NULL
   WHERE o.organization_id = p_org_id AND o.id = p_op_id AND o.state = 'needs_attention';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only secret changes that need attention can be retried'
      USING ERRCODE = '23514';
  END IF;
END $$;

-- ---------------------------------------------------------------------------- list
-- Unfinished secret changes of one integration, for the admin page (IDs only).
CREATE FUNCTION app.integration_api_secret_op_list(p_org_id uuid, p_integration_id uuid)
  RETURNS TABLE (op_id uuid, cognito_client_id text, kind text, state text, attempts smallint,
                 next_attempt_at timestamptz, last_error_code text, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
BEGIN
  RETURN QUERY
    SELECT o.id, o.cognito_client_id, o.kind, o.state, o.attempts, o.next_attempt_at,
           o.last_error_code, o.created_at
      FROM public.integration_api_secret_ops o
     WHERE o.organization_id = p_org_id AND o.integration_id = p_integration_id
       AND o.state <> 'done'
     ORDER BY o.created_at, o.id
     LIMIT 50;
END $$;

-- ------------------------------------------------------------------------- grants
REVOKE ALL ON FUNCTION app.integration_api_secret_recorded_ids(uuid),
  app.integration_api_secret_op_begin(uuid, uuid, text, text, text[], text),
  app.integration_api_secret_op_finish(uuid, uuid, uuid, text, text, boolean),
  app.integration_api_secret_op_fail(uuid, uuid, uuid, text),
  app.integration_api_secret_ops_claim(uuid, integer),
  app.integration_api_secret_op_retry(uuid, uuid),
  app.integration_api_secret_op_list(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.integration_api_secret_op_begin(uuid, uuid, text, text, text[], text),
  app.integration_api_secret_op_finish(uuid, uuid, uuid, text, text, boolean),
  app.integration_api_secret_op_fail(uuid, uuid, uuid, text),
  app.integration_api_secret_ops_claim(uuid, integer),
  app.integration_api_secret_op_retry(uuid, uuid),
  app.integration_api_secret_op_list(uuid, uuid)
  TO credentialtrack_app;

RESET ROLE;
