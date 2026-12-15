CREATE TABLE "integration_cognito_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"cognito_client_id" text,
	"state" text DEFAULT 'open' NOT NULL,
	"outcome" text,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reserve_expires_at" timestamp with time zone,
	"last_error_code" text,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "integration_cognito_tasks_kind" CHECK ("integration_cognito_tasks"."kind" IN ('create', 'delete')),
	CONSTRAINT "integration_cognito_tasks_state" CHECK ("integration_cognito_tasks"."state" IN ('open', 'done', 'needs_attention')),
	CONSTRAINT "integration_cognito_tasks_client_id_format" CHECK ("integration_cognito_tasks"."cognito_client_id" IS NULL OR "integration_cognito_tasks"."cognito_client_id" ~ '^[A-Za-z0-9_+]{1,128}$'),
	CONSTRAINT "integration_cognito_tasks_kind_fields" CHECK (("integration_cognito_tasks"."kind" = 'delete' AND "integration_cognito_tasks"."cognito_client_id" IS NOT NULL AND "integration_cognito_tasks"."reserve_expires_at" IS NULL)
       OR ("integration_cognito_tasks"."kind" = 'create' AND "integration_cognito_tasks"."reserve_expires_at" IS NOT NULL)),
	CONSTRAINT "integration_cognito_tasks_attempts" CHECK ("integration_cognito_tasks"."attempts" BETWEEN 0 AND 10),
	CONSTRAINT "integration_cognito_tasks_lease" CHECK (("integration_cognito_tasks"."lease_token" IS NULL) = ("integration_cognito_tasks"."lease_expires_at" IS NULL)),
	CONSTRAINT "integration_cognito_tasks_lifecycle" CHECK (("integration_cognito_tasks"."state" = 'done' AND "integration_cognito_tasks"."completed_at" IS NOT NULL AND "integration_cognito_tasks"."lease_token" IS NULL
            AND "integration_cognito_tasks"."outcome" IN ('confirmed', 'not_created', 'deleted', 'already_gone'))
       OR ("integration_cognito_tasks"."state" <> 'done' AND "integration_cognito_tasks"."completed_at" IS NULL AND "integration_cognito_tasks"."outcome" IS NULL)),
	CONSTRAINT "integration_cognito_tasks_error_code" CHECK ("integration_cognito_tasks"."last_error_code" IS NULL OR "integration_cognito_tasks"."last_error_code" ~ '^[a-z][a-z0-9_]{0,63}$')
);
--> statement-breakpoint
ALTER TABLE "integration_cognito_tasks" ADD CONSTRAINT "integration_cognito_tasks_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_cognito_tasks" ADD CONSTRAINT "integration_cognito_tasks_integration_fk" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_cognito_tasks_integration_idx" ON "integration_cognito_tasks" USING btree ("organization_id","integration_id");--> statement-breakpoint
CREATE INDEX "integration_cognito_tasks_created_by_idx" ON "integration_cognito_tasks" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "integration_cognito_tasks_due_idx" ON "integration_cognito_tasks" USING btree ("next_attempt_at") WHERE "integration_cognito_tasks"."state" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "integration_cognito_tasks_open_delete_key" ON "integration_cognito_tasks" USING btree ("cognito_client_id") WHERE "integration_cognito_tasks"."kind" = 'delete' AND "integration_cognito_tasks"."state" <> 'done';--> statement-breakpoint
-- =====================================================================================
-- Stage 13.2 Gate 1 - durable Cognito clean-up and signing-secret metadata (design 5.3, 13).
-- Web app (credentialtrack_app) only:
--   app.integration_signing_secret_list    metadata of an integration's signing secrets
--   app.integration_api_client_reserve     reserve a Cognito app client BEFORE creating it
--   app.integration_api_client_confirm     save the created client (replaces _add for the app)
--   app.integration_api_client_abandon     the creation failed (with its id: delete it later)
--   app.integration_cognito_tasks_claim    lease due clean-up tasks of THIS organization
--   app.integration_cognito_task_complete  / _fail / _retry / app.integration_cognito_task_list
-- Internal: app.integration_api_clients_cognito_cleanup() (trigger: revoked client -> task);
--           app.integration_api_client_add (0048) is no longer executable by the web app.
-- PostgreSQL alone decides which Cognito clients the API accepts (app.integration_guard: an
-- ACTIVE row in integration_api_clients). These tasks only tidy Cognito; leftover clients are
-- refused whatever their clean-up state. No task holds secret material.
-- Rules as in 0048 (SECURITY DEFINER, owner credentialtrack_rls, search_path pg_catalog, pg_temp,
-- REVOKE FROM PUBLIC, EXECUTE for exactly one role; every query filters by organization).
-- =====================================================================================
REVOKE ALL ON public.integration_cognito_tasks FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.integration_cognito_tasks TO credentialtrack_rls;

ALTER TABLE public.integration_cognito_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_cognito_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_helper_all ON public.integration_cognito_tasks AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

CREATE TRIGGER integration_cognito_tasks_created_at BEFORE INSERT OR UPDATE
  ON public.integration_cognito_tasks FOR EACH ROW EXECUTE FUNCTION app.set_created_at();

SET ROLE credentialtrack_rls;

-- --------------------------------------------------------- signing-secret metadata (D1)
-- Version, status and dates only: never kms_key_arn, encrypted_data_key, iv, ciphertext or
-- auth_tag.
CREATE FUNCTION app.integration_signing_secret_list(p_org_id uuid, p_integration_id uuid)
  RETURNS TABLE (secret_id uuid, version smallint, status text, created_at timestamptz,
                 retire_at timestamptz, revoked_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.integrations i
                  WHERE i.organization_id = p_org_id AND i.id = p_integration_id) THEN
    RAISE EXCEPTION 'Integration not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY
    SELECT s.id, s.version, s.status, s.created_at, s.retire_at, s.revoked_at
      FROM public.integration_signing_secrets s
     WHERE s.organization_id = p_org_id AND s.integration_id = p_integration_id
     ORDER BY s.version DESC;
END $$;

-- -------------------------------------------------------- reserve / confirm / abandon
-- Reserve BEFORE CreateUserPoolClient (client name ct-<task id>). Open reservations count
-- towards the limit of two API clients. The reservation can be confirmed for 15 minutes; after
-- that only the clean-up worker (13.8) may resolve it, by looking the client up by its name.
CREATE FUNCTION app.integration_api_client_reserve(p_org_id uuid, p_integration_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
  v_id uuid;
BEGIN
  IF v_i.status = 'archived' THEN
    RAISE EXCEPTION 'Archived integrations cannot get API clients' USING ERRCODE = '23514';
  END IF;
  IF (SELECT count(*) FROM public.integration_api_clients c
       WHERE c.organization_id = p_org_id AND c.integration_id = p_integration_id
         AND c.status = 'active')
     + (SELECT count(*) FROM public.integration_cognito_tasks t
         WHERE t.organization_id = p_org_id AND t.integration_id = p_integration_id
           AND t.kind = 'create' AND t.state = 'open' AND t.cognito_client_id IS NULL
           AND t.reserve_expires_at > now()) >= 2 THEN
    RAISE EXCEPTION 'Two API clients exist already: revoke one first' USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.integration_cognito_tasks (organization_id, integration_id, kind,
         reserve_expires_at, next_attempt_at, created_by_user_id)
  VALUES (p_org_id, p_integration_id, 'create', now() + interval '15 minutes',
          now() + interval '15 minutes', app.current_user_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- The Cognito client exists: save it (limit, audit integration.api_client_created) and close
-- the reservation, in one transaction. Refused once the reservation expired or was claimed.
CREATE FUNCTION app.integration_api_client_confirm(p_org_id uuid, p_integration_id uuid,
                                                   p_task_id uuid, p_cognito_client_id text)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
  v_t public.integration_cognito_tasks;
  v_id uuid;
BEGIN
  SELECT * INTO v_t FROM public.integration_cognito_tasks t
   WHERE t.organization_id = p_org_id AND t.integration_id = p_integration_id
     AND t.id = p_task_id AND t.kind = 'create'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Credential reservation not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_t.state <> 'open' OR v_t.cognito_client_id IS NOT NULL OR v_t.lease_token IS NOT NULL
     OR v_t.reserve_expires_at <= now() THEN
    RAISE EXCEPTION 'The credential reservation has expired' USING ERRCODE = '23514';
  END IF;
  -- 0048's function: archived check, limit of two active clients, insert, audit.
  v_id := app.integration_api_client_add(p_org_id, p_integration_id, p_cognito_client_id);
  UPDATE public.integration_cognito_tasks t
     SET state = 'done', outcome = 'confirmed', cognito_client_id = p_cognito_client_id,
         completed_at = now()
   WHERE t.organization_id = p_org_id AND t.id = p_task_id;
  RETURN v_id;
END $$;

-- The creation did not succeed. Without a client id: Cognito refused for certain -> nothing to
-- clean up. With the id (created, but the save failed): the task becomes a deletion of exactly
-- that client. Idempotent; never touches a confirmed or finished reservation.
CREATE FUNCTION app.integration_api_client_abandon(p_org_id uuid, p_integration_id uuid,
                                                   p_task_id uuid, p_cognito_client_id text)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_t public.integration_cognito_tasks;
BEGIN
  SELECT * INTO v_t FROM public.integration_cognito_tasks t
   WHERE t.organization_id = p_org_id AND t.integration_id = p_integration_id
     AND t.id = p_task_id AND t.kind = 'create'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Credential reservation not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_t.state <> 'open' OR v_t.cognito_client_id IS NOT NULL OR v_t.lease_token IS NOT NULL THEN
    RETURN;
  END IF;
  IF p_cognito_client_id IS NULL THEN
    UPDATE public.integration_cognito_tasks t
       SET state = 'done', outcome = 'not_created', completed_at = now()
     WHERE t.organization_id = p_org_id AND t.id = p_task_id;
  ELSIF EXISTS (SELECT 1 FROM public.integration_api_clients c
                 WHERE c.cognito_client_id = p_cognito_client_id) THEN
    -- Saved after all (or the id belongs to another client): never schedule its deletion.
    RAISE EXCEPTION 'That API client is in use' USING ERRCODE = '23514';
  ELSE
    UPDATE public.integration_cognito_tasks t
       SET cognito_client_id = p_cognito_client_id, next_attempt_at = now()
     WHERE t.organization_id = p_org_id AND t.id = p_task_id;
  END IF;
END $$;

-- ------------------------------------------------------------- clean-up task runner
-- Leases due tasks of THIS organization whose Cognito client id is known (deletions, and
-- abandoned creations with an id). Creations without an id are left to the 13.8 worker, which
-- finds the client by its reserved name. A client that has a row in integration_api_clients
-- that is not revoked is never handed out for deletion. Tasks whose lease expired after the
-- last allowed attempt become needs_attention.
CREATE FUNCTION app.integration_cognito_tasks_claim(p_org_id uuid, p_limit integer)
  RETURNS TABLE (task_id uuid, integration_id uuid, kind text, cognito_client_id text,
                 lease_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 25);
BEGIN
  UPDATE public.integration_cognito_tasks t
     SET state = 'needs_attention', lease_token = NULL, lease_expires_at = NULL,
         last_error_code = 'lease_expired'
   WHERE t.organization_id = p_org_id AND t.state = 'open' AND t.attempts >= 10
     AND t.lease_token IS NOT NULL AND t.lease_expires_at <= now();
  RETURN QUERY
    UPDATE public.integration_cognito_tasks t
       SET lease_token = pg_catalog.gen_random_uuid(),
           lease_expires_at = now() + interval '2 minutes',
           attempts = t.attempts + 1
     WHERE t.id IN (
             SELECT d.id FROM public.integration_cognito_tasks d
              WHERE d.organization_id = p_org_id AND d.state = 'open'
                AND d.cognito_client_id IS NOT NULL AND d.attempts < 10
                AND d.next_attempt_at <= now()
                AND (d.lease_token IS NULL OR d.lease_expires_at <= now())
                AND NOT EXISTS (SELECT 1 FROM public.integration_api_clients c
                                 WHERE c.cognito_client_id = d.cognito_client_id
                                   AND c.status <> 'revoked')
              ORDER BY d.next_attempt_at, d.id
              LIMIT v_limit
              FOR UPDATE SKIP LOCKED)
       AND t.organization_id = p_org_id
    RETURNING t.id, t.integration_id, t.kind, t.cognito_client_id, t.lease_token;
END $$;

-- The Cognito client is gone: 'deleted' (we deleted it) or 'already_gone' (not found).
CREATE FUNCTION app.integration_cognito_task_complete(p_org_id uuid, p_task_id uuid,
                                                      p_lease_token uuid, p_outcome text)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('deleted', 'already_gone') THEN
    RAISE EXCEPTION 'invalid_outcome' USING ERRCODE = '22023';
  END IF;
  UPDATE public.integration_cognito_tasks t
     SET state = 'done', outcome = p_outcome, completed_at = now(), lease_token = NULL,
         lease_expires_at = NULL, last_error_code = NULL
   WHERE t.organization_id = p_org_id AND t.id = p_task_id AND t.state = 'open'
     AND t.lease_token = p_lease_token AND t.lease_expires_at > now();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cleanup_lease_invalid' USING ERRCODE = '42501';
  END IF;
END $$;

-- A failed attempt: retry after 1 min, 5 min, 15 min, 1 h, then every 6 h; after the 10th
-- attempt the task needs attention (shown to admins, never dropped). Returns the new state.
CREATE FUNCTION app.integration_cognito_task_fail(p_org_id uuid, p_task_id uuid,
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
  UPDATE public.integration_cognito_tasks t
     SET state = CASE WHEN t.attempts >= 10 THEN 'needs_attention' ELSE 'open' END,
         next_attempt_at = now() + CASE t.attempts
                                     WHEN 1 THEN interval '1 minute'
                                     WHEN 2 THEN interval '5 minutes'
                                     WHEN 3 THEN interval '15 minutes'
                                     WHEN 4 THEN interval '1 hour'
                                     ELSE interval '6 hours' END,
         last_error_code = v_code, lease_token = NULL, lease_expires_at = NULL
   WHERE t.organization_id = p_org_id AND t.id = p_task_id AND t.state = 'open'
     AND t.lease_token = p_lease_token AND t.lease_expires_at > now()
  RETURNING t.state INTO v_state;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cleanup_lease_invalid' USING ERRCODE = '42501';
  END IF;
  RETURN v_state;
END $$;

-- Unfinished clean-up of one integration, for the admin page (no secrets).
CREATE FUNCTION app.integration_cognito_task_list(p_org_id uuid, p_integration_id uuid)
  RETURNS TABLE (task_id uuid, kind text, state text, attempts smallint,
                 next_attempt_at timestamptz, last_error_code text, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
BEGIN
  RETURN QUERY
    SELECT t.id, t.kind, t.state, t.attempts, t.next_attempt_at, t.last_error_code, t.created_at
      FROM public.integration_cognito_tasks t
     WHERE t.organization_id = p_org_id AND t.integration_id = p_integration_id
       AND t.state <> 'done'
     ORDER BY t.created_at, t.id
     LIMIT 50;
END $$;

-- An admin retries a task that needs attention (attempts start again).
CREATE FUNCTION app.integration_cognito_task_retry(p_org_id uuid, p_task_id uuid)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
BEGIN
  UPDATE public.integration_cognito_tasks t
     SET state = 'open', attempts = 0, next_attempt_at = now(), last_error_code = NULL
   WHERE t.organization_id = p_org_id AND t.id = p_task_id AND t.state = 'needs_attention';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only clean-up tasks that need attention can be retried'
      USING ERRCODE = '23514';
  END IF;
END $$;

-- ---------------------------------------------------- revoked client -> delete task
-- In the same transaction as the revocation (revoke, archive or any later path).
CREATE FUNCTION app.integration_api_clients_cognito_cleanup() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.integration_cognito_tasks (organization_id, integration_id, kind,
         cognito_client_id, next_attempt_at, created_by_user_id)
  VALUES (NEW.organization_id, NEW.integration_id, 'delete', NEW.cognito_client_id, now(),
          app.current_user_id())
  ON CONFLICT (cognito_client_id) WHERE kind = 'delete' AND state <> 'done' DO NOTHING;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------------- grants
REVOKE ALL ON FUNCTION app.integration_signing_secret_list(uuid, uuid),
  app.integration_api_client_reserve(uuid, uuid),
  app.integration_api_client_confirm(uuid, uuid, uuid, text),
  app.integration_api_client_abandon(uuid, uuid, uuid, text),
  app.integration_cognito_tasks_claim(uuid, integer),
  app.integration_cognito_task_complete(uuid, uuid, uuid, text),
  app.integration_cognito_task_fail(uuid, uuid, uuid, text),
  app.integration_cognito_task_list(uuid, uuid),
  app.integration_cognito_task_retry(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.integration_signing_secret_list(uuid, uuid),
  app.integration_api_client_reserve(uuid, uuid),
  app.integration_api_client_confirm(uuid, uuid, uuid, text),
  app.integration_api_client_abandon(uuid, uuid, uuid, text),
  app.integration_cognito_tasks_claim(uuid, integer),
  app.integration_cognito_task_complete(uuid, uuid, uuid, text),
  app.integration_cognito_task_fail(uuid, uuid, uuid, text),
  app.integration_cognito_task_list(uuid, uuid),
  app.integration_cognito_task_retry(uuid, uuid)
  TO credentialtrack_app;
-- Decision B: Cognito clients are recorded only through reserve -> confirm.
REVOKE EXECUTE ON FUNCTION app.integration_api_client_add(uuid, uuid, text)
  FROM credentialtrack_app;

RESET ROLE;

CREATE TRIGGER integration_api_clients_cognito_cleanup AFTER UPDATE OF status
  ON public.integration_api_clients FOR EACH ROW
  WHEN (OLD.status = 'active' AND NEW.status = 'revoked')
  EXECUTE FUNCTION app.integration_api_clients_cognito_cleanup();

-- Created while PUBLIC may still execute it (CREATE TRIGGER checks EXECUTE); then nobody may.
SET ROLE credentialtrack_rls;
REVOKE ALL ON FUNCTION app.integration_api_clients_cognito_cleanup() FROM PUBLIC;
RESET ROLE;
