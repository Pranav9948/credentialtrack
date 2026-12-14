CREATE TYPE "public"."integration_status" AS ENUM('active', 'disabled', 'archived');--> statement-breakpoint
CREATE TABLE "integration_api_clients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"cognito_client_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "integration_api_clients_cognito_client_id_key" UNIQUE("cognito_client_id"),
	CONSTRAINT "integration_api_clients_client_id_format" CHECK ("integration_api_clients"."cognito_client_id" ~ '^[A-Za-z0-9_+]{1,128}$'),
	CONSTRAINT "integration_api_clients_lifecycle" CHECK (("integration_api_clients"."status" = 'active' AND "integration_api_clients"."revoked_at" IS NULL)
       OR ("integration_api_clients"."status" = 'revoked' AND "integration_api_clients"."revoked_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "integration_signing_secrets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"version" smallint NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"kms_key_arn" text,
	"encrypted_data_key" "bytea",
	"iv" "bytea",
	"ciphertext" "bytea",
	"auth_tag" "bytea",
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retire_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "integration_signing_secrets_version_key" UNIQUE("integration_id","version"),
	CONSTRAINT "integration_signing_secrets_version_range" CHECK ("integration_signing_secrets"."version" BETWEEN 1 AND 32000),
	CONSTRAINT "integration_signing_secrets_lifecycle" CHECK (("integration_signing_secrets"."status" = 'active' AND "integration_signing_secrets"."retire_at" IS NULL AND "integration_signing_secrets"."revoked_at" IS NULL)
       OR ("integration_signing_secrets"."status" = 'retiring' AND "integration_signing_secrets"."retire_at" IS NOT NULL AND "integration_signing_secrets"."revoked_at" IS NULL)
       OR ("integration_signing_secrets"."status" = 'revoked' AND "integration_signing_secrets"."revoked_at" IS NOT NULL)),
	CONSTRAINT "integration_signing_secrets_material" CHECK (("integration_signing_secrets"."status" = 'revoked' AND "integration_signing_secrets"."kms_key_arn" IS NULL AND "integration_signing_secrets"."encrypted_data_key" IS NULL
            AND "integration_signing_secrets"."iv" IS NULL AND "integration_signing_secrets"."ciphertext" IS NULL AND "integration_signing_secrets"."auth_tag" IS NULL)
       OR ("integration_signing_secrets"."status" <> 'revoked'
            AND "integration_signing_secrets"."kms_key_arn" ~ '^arn:aws[a-z-]*:kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]{1,128}$'
            AND octet_length("integration_signing_secrets"."encrypted_data_key") BETWEEN 1 AND 1024
            AND octet_length("integration_signing_secrets"."iv") = 12 AND octet_length("integration_signing_secrets"."auth_tag") = 16
            AND octet_length("integration_signing_secrets"."ciphertext") BETWEEN 1 AND 256))
);
--> statement-breakpoint
CREATE TABLE "integrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"public_id" text NOT NULL,
	"name" text NOT NULL,
	"provider" text DEFAULT 'generic_hmac_v1' NOT NULL,
	"status" "integration_status" DEFAULT 'active' NOT NULL,
	"acting_user_id" uuid NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"allowed_event_types" text[] DEFAULT '{}'::text[] NOT NULL,
	"rate_limits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	CONSTRAINT "integrations_public_id_key" UNIQUE("public_id"),
	CONSTRAINT "integrations_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "integrations_public_id_format" CHECK ("integrations"."public_id" ~ '^int_[A-Za-z0-9]{22}$'),
	CONSTRAINT "integrations_name_valid" CHECK (char_length(btrim("integrations"."name")) BETWEEN 1 AND 100 AND "integrations"."name" !~ '[[:cntrl:]]'),
	CONSTRAINT "integrations_provider" CHECK ("integrations"."provider" IN ('generic_hmac_v1')),
	CONSTRAINT "integrations_scopes_valid" CHECK ("integrations"."scopes" <@ ARRAY['events.read', 'events.replay', 'members.read', 'enrollments.read', 'enrollments.write', 'certificates.read']::text[]
       AND array_position("integrations"."scopes", NULL) IS NULL),
	CONSTRAINT "integrations_event_types_valid" CHECK ("integrations"."allowed_event_types" <@ ARRAY['ping', 'enrollment.requested']::text[]
       AND array_position("integrations"."allowed_event_types", NULL) IS NULL),
	CONSTRAINT "integrations_rate_limits_valid" CHECK (jsonb_typeof("integrations"."rate_limits") = 'object' AND pg_column_size("integrations"."rate_limits") <= 512),
	CONSTRAINT "integrations_lifecycle" CHECK (("integrations"."status" = 'active' AND "integrations"."disabled_at" IS NULL AND "integrations"."archived_at" IS NULL)
       OR ("integrations"."status" = 'disabled' AND "integrations"."disabled_at" IS NOT NULL AND "integrations"."archived_at" IS NULL)
       OR ("integrations"."status" = 'archived' AND "integrations"."archived_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "integration_api_clients" ADD CONSTRAINT "integration_api_clients_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_api_clients" ADD CONSTRAINT "integration_api_clients_integration_fk" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_signing_secrets" ADD CONSTRAINT "integration_signing_secrets_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_signing_secrets" ADD CONSTRAINT "integration_signing_secrets_integration_fk" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_acting_member_fk" FOREIGN KEY ("organization_id","acting_user_id") REFERENCES "public"."memberships"("organization_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_api_clients_integration_idx" ON "integration_api_clients" USING btree ("organization_id","integration_id");--> statement-breakpoint
CREATE INDEX "integration_api_clients_created_by_idx" ON "integration_api_clients" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "integration_signing_secrets_integration_idx" ON "integration_signing_secrets" USING btree ("organization_id","integration_id","status");--> statement-breakpoint
CREATE INDEX "integration_signing_secrets_created_by_idx" ON "integration_signing_secrets" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "integrations_acting_member_idx" ON "integrations" USING btree ("organization_id","acting_user_id");--> statement-breakpoint
CREATE INDEX "integrations_created_by_idx" ON "integrations" USING btree ("created_by_user_id");--> statement-breakpoint
-- =====================================================================================
-- Stage 13.2 - Integrations (docs/stage-13-integrations-design.md, revision 3.2, Section 14)
--
-- Roles (created by scripts/db/bootstrap.mts BEFORE this migration; no table privileges):
--   credentialtrack_integration_ingest     webhook ingest Lambda      -> app.ingest_*    (0049)
--   credentialtrack_integration_processor  event processor Lambda     -> app.processor_* (0049/0050)
--   credentialtrack_integration_api        external API Lambda        -> app.api_*       (0050)
-- None is a member of any role. Each can only EXECUTE its own allow-list.
--
-- Rules for every function in 0048-0050 (tests/db/integration-roles.test.ts):
--   * SECURITY DEFINER, owned by credentialtrack_rls (NOLOGIN), SET search_path = pg_catalog, pg_temp
--   * every reference schema-qualified; no dynamic SQL
--   * REVOKE ALL FROM PUBLIC, then EXECUTE for exactly one role (internal helpers: nobody)
--   * integration-role functions never take an organization id: the tenant comes from the
--     integration row (ingest), the claimed event row (processor) or the verified context (api),
--     and every tenant query filters on it explicitly.
-- The web app (credentialtrack_app) may READ integrations and API clients of its organization
-- (owners and admins) and calls the web-only admin functions below. It never reads the
-- signing-secret table.
-- =====================================================================================
DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['credentialtrack_integration_ingest',
                                'credentialtrack_integration_processor',
                                'credentialtrack_integration_api'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      RAISE EXCEPTION 'Role % is missing: run `npm run db:bootstrap` before migrating', v_role;
    END IF;
  END LOOP;
END $$;

-- The integration roles may resolve functions in schema app; nothing else (no public, no TEMP).
GRANT USAGE ON SCHEMA app TO credentialtrack_integration_ingest,
  credentialtrack_integration_processor, credentialtrack_integration_api;

-- ---------------------------------------------------------------------- privileges
REVOKE ALL ON public.integrations, public.integration_api_clients,
  public.integration_signing_secrets FROM PUBLIC, credentialtrack_app;
GRANT SELECT ON public.integrations, public.integration_api_clients TO credentialtrack_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.integrations, public.integration_api_clients,
  public.integration_signing_secrets TO credentialtrack_rls;
-- Integration enrollments run inside functions owned by the helper role (0049), which then
-- inserts through the existing enrollments guard trigger, foreign keys and unique index.
GRANT INSERT ON public.enrollments TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integrations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.integration_api_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_api_clients FORCE ROW LEVEL SECURITY;
ALTER TABLE public.integration_signing_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_signing_secrets FORCE ROW LEVEL SECURITY;

-- integrations:manage = owner, admin (src/server/authz/permissions.ts).
CREATE POLICY integrations_select ON public.integrations FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));
CREATE POLICY integration_api_clients_select ON public.integration_api_clients FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));

CREATE POLICY rls_helper_all ON public.integrations AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.integration_api_clients AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.integration_signing_secrets AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

-- ------------------------------------------------------------------------ triggers
CREATE TRIGGER integrations_timestamps BEFORE INSERT OR UPDATE ON public.integrations
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER integration_api_clients_created_at BEFORE INSERT OR UPDATE
  ON public.integration_api_clients FOR EACH ROW EXECUTE FUNCTION app.set_created_at();
CREATE TRIGGER integration_signing_secrets_created_at BEFORE INSERT OR UPDATE
  ON public.integration_signing_secrets FOR EACH ROW EXECUTE FUNCTION app.set_created_at();

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------ internal helpers
-- Not executable by any login role (no grants). Called only by the functions below.

-- Scope -> roles whose permission it needs (mirrors permissions.ts; test 22g compares them).
CREATE FUNCTION app.integration_scope_roles(p_scope text) RETURNS public.member_role[]
  LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT CASE p_scope
    WHEN 'events.read'       THEN ARRAY['owner', 'admin']::public.member_role[]
    WHEN 'events.replay'     THEN ARRAY['owner', 'admin']::public.member_role[]
    WHEN 'members.read'      THEN ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]
    WHEN 'enrollments.read'  THEN ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]
    WHEN 'enrollments.write' THEN ARRAY['owner', 'admin', 'coordinator']::public.member_role[]
    WHEN 'certificates.read' THEN ARRAY['owner', 'admin', 'coordinator']::public.member_role[]
    ELSE ARRAY[]::public.member_role[] END $$;

-- The authorization guard of every integration function. Loads the integration (FOR SHARE:
-- a concurrent disable/archive waits for this transaction) and refuses with 42501 unless the
-- integration and its organization are active, the API client (if given) is active and belongs
-- to it, the scope (if given) is in its CURRENT scopes, and the acting member is still active
-- with a role that grants the scope's permission (no scope: an Owner or Admin).
CREATE FUNCTION app.integration_guard(p_integration_id uuid, p_scope text, p_client_id text)
  RETURNS public.integrations
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_i public.integrations;
  v_roles public.member_role[];
BEGIN
  SELECT * INTO v_i FROM public.integrations i WHERE i.id = p_integration_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'integration_not_found' USING ERRCODE = '42501';
  END IF;
  IF v_i.status <> 'active' THEN
    RAISE EXCEPTION 'integration_inactive' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.organizations o
                  WHERE o.id = v_i.organization_id AND o.status = 'active') THEN
    RAISE EXCEPTION 'organization_inactive' USING ERRCODE = '42501';
  END IF;
  IF p_client_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.integration_api_clients c
        WHERE c.organization_id = v_i.organization_id AND c.integration_id = v_i.id
          AND c.cognito_client_id = p_client_id AND c.status = 'active') THEN
    RAISE EXCEPTION 'api_client_inactive' USING ERRCODE = '42501';
  END IF;
  IF p_scope IS NOT NULL AND NOT (p_scope = ANY (v_i.scopes)) THEN
    RAISE EXCEPTION 'scope_not_allowed' USING ERRCODE = '42501';
  END IF;
  v_roles := CASE WHEN p_scope IS NULL THEN ARRAY['owner', 'admin']::public.member_role[]
                  ELSE app.integration_scope_roles(p_scope) END;
  IF NOT EXISTS (SELECT 1 FROM public.memberships m
                  WHERE m.organization_id = v_i.organization_id
                    AND m.user_id = v_i.acting_user_id
                    AND m.status = 'active' AND m.role = ANY (v_roles)) THEN
    RAISE EXCEPTION 'acting_member_invalid' USING ERRCODE = '42501';
  END IF;
  RETURN v_i;
END $$;

-- Web admin check: the caller manages integrations of the current organization.
CREATE FUNCTION app.integration_admin_check(p_org_id uuid) RETURNS public.member_role
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role;
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin']::public.member_role[]) THEN
    RAISE EXCEPTION 'You do not have permission to manage integrations' USING ERRCODE = '42501';
  END IF;
  SELECT m.role INTO v_role FROM public.memberships m
   WHERE m.organization_id = p_org_id AND m.user_id = app.current_user_id();
  RETURN v_role;
END $$;

-- Validates a scope list and event-type list against the catalogue and the given role.
CREATE FUNCTION app.integration_check_config(p_role public.member_role, p_scopes text[],
                                             p_event_types text[]) RETURNS void
  LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_scope text;
BEGIN
  IF p_scopes IS NULL OR p_event_types IS NULL
     OR array_position(p_scopes, NULL) IS NOT NULL
     OR array_position(p_event_types, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Scopes and event types are required' USING ERRCODE = '23514';
  END IF;
  FOREACH v_scope IN ARRAY p_scopes LOOP
    IF NOT (p_role = ANY (app.integration_scope_roles(v_scope))) THEN
      RAISE EXCEPTION 'Scope % is not allowed', v_scope USING ERRCODE = '23514';
    END IF;
  END LOOP;
  IF NOT (p_event_types <@ ARRAY['ping', 'enrollment.requested']::text[]) THEN
    RAISE EXCEPTION 'Unknown event type' USING ERRCODE = '23514';
  END IF;
  -- Processing enrollment.requested events needs the enrollments.write scope.
  IF 'enrollment.requested' = ANY (p_event_types)
     AND NOT ('enrollments.write' = ANY (p_scopes)) THEN
    RAISE EXCEPTION 'enrollment.requested needs the enrollments.write scope' USING ERRCODE = '23514';
  END IF;
END $$;

-- A random public id: int_ + 22 characters [A-Za-z0-9] (about 131 bits).
CREATE FUNCTION app.integration_new_public_id() RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT 'int_' || substr(pg_catalog.translate(pg_catalog.encode(
           pg_catalog.uuid_send(pg_catalog.gen_random_uuid())
           || pg_catalog.uuid_send(pg_catalog.gen_random_uuid())
           || pg_catalog.uuid_send(pg_catalog.gen_random_uuid()), 'base64'), '+/=', ''), 1, 22) $$;

-- Locks one integration of the current organization for an admin change.
CREATE FUNCTION app.integration_lock_for_admin(p_org_id uuid, p_integration_id uuid)
  RETURNS public.integrations
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_i public.integrations;
BEGIN
  SELECT * INTO v_i FROM public.integrations i
   WHERE i.organization_id = p_org_id AND i.id = p_integration_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Integration not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_i;
END $$;

-- -------------------------------------------------------- membership guard (design 13.7)
-- The acting member of a non-archived integration cannot be removed, suspended or given a role
-- without integrations:manage until the integration is reassigned. Deleting the whole
-- organization is allowed (its integrations go with it).
CREATE FUNCTION app.memberships_integration_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status = 'active'
     AND NEW.role IN ('owner', 'admin') AND NEW.user_id = OLD.user_id
     AND NEW.organization_id = OLD.organization_id THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.integrations i
              WHERE i.organization_id = OLD.organization_id
                AND i.acting_user_id = OLD.user_id AND i.status <> 'archived')
     AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = OLD.organization_id) THEN
    RAISE EXCEPTION 'This member acts for an integration: reassign the integration first'
      USING ERRCODE = '23514';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

-- ------------------------------------------------------------ web-only admin functions
CREATE FUNCTION app.integration_create(p_org_id uuid, p_name text, p_scopes text[],
                                       p_event_types text[])
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_user uuid := app.current_user_id();
  v_id uuid;
BEGIN
  PERFORM app.integration_check_config(v_role, p_scopes, p_event_types);
  INSERT INTO public.integrations (organization_id, public_id, name, acting_user_id, scopes,
                                   allowed_event_types, created_by_user_id)
  VALUES (p_org_id, app.integration_new_public_id(), btrim(p_name), v_user, p_scopes,
          p_event_types, v_user)
  RETURNING id INTO v_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'integration.created', 'integration', v_id::text,
          jsonb_build_object('scopes', p_scopes, 'eventTypes', p_event_types));
  RETURN v_id;
END $$;

CREATE FUNCTION app.integration_update(p_org_id uuid, p_integration_id uuid, p_name text,
                                       p_scopes text[], p_event_types text[])
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
BEGIN
  IF v_i.status = 'archived' THEN
    RAISE EXCEPTION 'Archived integrations cannot be changed' USING ERRCODE = '23514';
  END IF;
  PERFORM app.integration_check_config(v_role, p_scopes, p_event_types);
  UPDATE public.integrations i
     SET name = btrim(p_name), scopes = p_scopes, allowed_event_types = p_event_types
   WHERE i.organization_id = p_org_id AND i.id = p_integration_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(),
          CASE WHEN v_i.scopes IS DISTINCT FROM p_scopes THEN 'integration.scopes_changed'
               ELSE 'integration.updated' END,
          'integration', p_integration_id::text,
          jsonb_build_object('scopes', p_scopes, 'eventTypes', p_event_types,
                             'previousScopes', v_i.scopes));
END $$;

CREATE FUNCTION app.integration_disable(p_org_id uuid, p_integration_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
BEGIN
  IF v_i.status <> 'active' THEN
    RAISE EXCEPTION 'Only an active integration can be disabled' USING ERRCODE = '23514';
  END IF;
  UPDATE public.integrations i SET status = 'disabled', disabled_at = now()
   WHERE i.organization_id = p_org_id AND i.id = p_integration_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id)
  VALUES (p_org_id, app.current_user_id(), 'integration.disabled', 'integration',
          p_integration_id::text);
END $$;

CREATE FUNCTION app.integration_enable(p_org_id uuid, p_integration_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
BEGIN
  IF v_i.status <> 'disabled' THEN
    RAISE EXCEPTION 'Only a disabled integration can be enabled' USING ERRCODE = '23514';
  END IF;
  UPDATE public.integrations i SET status = 'active', disabled_at = NULL
   WHERE i.organization_id = p_org_id AND i.id = p_integration_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id)
  VALUES (p_org_id, app.current_user_id(), 'integration.enabled', 'integration',
          p_integration_id::text);
END $$;

CREATE FUNCTION app.integration_reassign(p_org_id uuid, p_integration_id uuid,
                                         p_new_user_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
  v_new_role public.member_role;
  v_scope text;
BEGIN
  IF v_i.status = 'archived' THEN
    RAISE EXCEPTION 'Archived integrations cannot be reassigned' USING ERRCODE = '23514';
  END IF;
  SELECT m.role INTO v_new_role FROM public.memberships m
   WHERE m.organization_id = p_org_id AND m.user_id = p_new_user_id AND m.status = 'active';
  IF NOT FOUND OR v_new_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'The new acting member must be an active Owner or Admin'
      USING ERRCODE = '23514';
  END IF;
  FOREACH v_scope IN ARRAY v_i.scopes LOOP
    IF NOT (v_new_role = ANY (app.integration_scope_roles(v_scope))) THEN
      RAISE EXCEPTION 'The new acting member cannot hold scope %', v_scope USING ERRCODE = '23514';
    END IF;
  END LOOP;
  UPDATE public.integrations i SET acting_user_id = p_new_user_id
   WHERE i.organization_id = p_org_id AND i.id = p_integration_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'integration.acting_member_reassigned',
          'integration', p_integration_id::text,
          jsonb_build_object('previousUserId', v_i.acting_user_id, 'newUserId', p_new_user_id));
END $$;

-- Adds a signing secret (KMS envelope-encrypted by the web app; the id is part of the KMS
-- encryption context, so the caller chooses it). An existing active secret starts retiring
-- (7-day overlap). At most two non-revoked secrets.
CREATE FUNCTION app.integration_secret_add(p_org_id uuid, p_integration_id uuid,
                                           p_secret_id uuid, p_kms_key_arn text,
                                           p_encrypted_data_key bytea, p_iv bytea,
                                           p_ciphertext bytea, p_auth_tag bytea)
  RETURNS smallint
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
  v_live integer;
  v_rotated boolean;
  v_version smallint;
BEGIN
  IF v_i.status = 'archived' THEN
    RAISE EXCEPTION 'Archived integrations cannot get new secrets' USING ERRCODE = '23514';
  END IF;
  SELECT count(*) INTO v_live FROM public.integration_signing_secrets s
   WHERE s.organization_id = p_org_id AND s.integration_id = p_integration_id
     AND s.status <> 'revoked';
  IF v_live >= 2 THEN
    RAISE EXCEPTION 'Two signing secrets exist already: revoke one first' USING ERRCODE = '23514';
  END IF;
  UPDATE public.integration_signing_secrets s
     SET status = 'retiring', retire_at = now() + interval '7 days'
   WHERE s.organization_id = p_org_id AND s.integration_id = p_integration_id
     AND s.status = 'active';
  v_rotated := FOUND;
  SELECT coalesce(max(s.version), 0) + 1 INTO v_version FROM public.integration_signing_secrets s
   WHERE s.organization_id = p_org_id AND s.integration_id = p_integration_id;
  INSERT INTO public.integration_signing_secrets (id, organization_id, integration_id, version,
         kms_key_arn, encrypted_data_key, iv, ciphertext, auth_tag, created_by_user_id)
  VALUES (p_secret_id, p_org_id, p_integration_id, v_version, p_kms_key_arn,
          p_encrypted_data_key, p_iv, p_ciphertext, p_auth_tag, app.current_user_id());
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(),
          CASE WHEN v_rotated THEN 'integration.signing_secret_rotated'
               ELSE 'integration.signing_secret_created' END,
          'integration', p_integration_id::text,
          jsonb_build_object('secretId', p_secret_id, 'version', v_version));
  RETURN v_version;
END $$;

CREATE FUNCTION app.integration_secret_revoke(p_org_id uuid, p_integration_id uuid,
                                              p_secret_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
BEGIN
  UPDATE public.integration_signing_secrets s
     SET status = 'revoked', revoked_at = now(), kms_key_arn = NULL, encrypted_data_key = NULL,
         iv = NULL, ciphertext = NULL, auth_tag = NULL
   WHERE s.organization_id = p_org_id AND s.integration_id = p_integration_id
     AND s.id = p_secret_id AND s.status <> 'revoked';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Signing secret not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'integration.credential_revoked', 'integration',
          p_integration_id::text, jsonb_build_object('kind', 'signing_secret', 'secretId', p_secret_id));
END $$;

CREATE FUNCTION app.integration_api_client_add(p_org_id uuid, p_integration_id uuid,
                                               p_cognito_client_id text) RETURNS uuid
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
         AND c.status = 'active') >= 2 THEN
    RAISE EXCEPTION 'Two API clients exist already: revoke one first' USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.integration_api_clients (organization_id, integration_id,
                                              cognito_client_id, created_by_user_id)
  VALUES (p_org_id, p_integration_id, p_cognito_client_id, app.current_user_id())
  RETURNING id INTO v_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'integration.api_client_created', 'integration',
          p_integration_id::text, jsonb_build_object('apiClientId', v_id));
  RETURN v_id;
END $$;

CREATE FUNCTION app.integration_api_client_revoke(p_org_id uuid, p_integration_id uuid,
                                                  p_cognito_client_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
  v_id uuid;
BEGIN
  UPDATE public.integration_api_clients c SET status = 'revoked', revoked_at = now()
   WHERE c.organization_id = p_org_id AND c.integration_id = p_integration_id
     AND c.cognito_client_id = p_cognito_client_id AND c.status = 'active'
  RETURNING c.id INTO v_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'API client not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'integration.credential_revoked', 'integration',
          p_integration_id::text, jsonb_build_object('kind', 'api_client', 'apiClientId', v_id));
END $$;

-- ------------------------------------------------------------------------- grants
REVOKE ALL ON FUNCTION app.integration_scope_roles(text),
  app.integration_guard(uuid, text, text), app.integration_admin_check(uuid),
  app.integration_check_config(public.member_role, text[], text[]),
  app.integration_new_public_id(), app.integration_lock_for_admin(uuid, uuid),
  app.integration_create(uuid, text, text[], text[]),
  app.integration_update(uuid, uuid, text, text[], text[]),
  app.integration_disable(uuid, uuid), app.integration_enable(uuid, uuid),
  app.integration_reassign(uuid, uuid, uuid),
  app.integration_secret_add(uuid, uuid, uuid, text, bytea, bytea, bytea, bytea),
  app.integration_secret_revoke(uuid, uuid, uuid),
  app.integration_api_client_add(uuid, uuid, text),
  app.integration_api_client_revoke(uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.integration_create(uuid, text, text[], text[]),
  app.integration_update(uuid, uuid, text, text[], text[]),
  app.integration_disable(uuid, uuid), app.integration_enable(uuid, uuid),
  app.integration_reassign(uuid, uuid, uuid),
  app.integration_secret_add(uuid, uuid, uuid, text, bytea, bytea, bytea, bytea),
  app.integration_secret_revoke(uuid, uuid, uuid),
  app.integration_api_client_add(uuid, uuid, text),
  app.integration_api_client_revoke(uuid, uuid, text)
  TO credentialtrack_app;

RESET ROLE;

CREATE TRIGGER memberships_integration_guard BEFORE UPDATE OR DELETE ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION app.memberships_integration_guard();

-- The trigger is created while PUBLIC may still execute the function (CREATE TRIGGER checks
-- EXECUTE; firing does not); then nobody may call it directly.
SET ROLE credentialtrack_rls;
REVOKE ALL ON FUNCTION app.memberships_integration_guard() FROM PUBLIC;
RESET ROLE;
