-- ------------------------------------------------------------------------ roles
-- PREFLIGHT. Everything below relies on these two roles, so the migration stops when they are not
-- safe. It only reads: the roles themselves come from scripts/db/bootstrap.mts.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_roles r
       WHERE r.rolname IN ('credentialtrack_app', 'credentialtrack_rls')) <> 2 THEN
    RAISE EXCEPTION 'Assistant preflight: a database role is missing' USING ERRCODE = '42501';
  END IF;

  -- 1. No elevated privilege, no way around row security. The helper role cannot log in.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
              WHERE r.rolname IN ('credentialtrack_app', 'credentialtrack_rls')
                AND (r.rolsuper OR r.rolbypassrls OR r.rolreplication OR r.rolcreaterole
                     OR r.rolcreatedb OR r.rolinherit
                     OR (r.rolname = 'credentialtrack_rls' AND r.rolcanlogin))) THEN
    RAISE EXCEPTION 'Assistant preflight: a database role has too many rights'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Neither role is a member of ANY role: nothing to inherit, nothing to SET ROLE to. A grant
  --    without INHERIT or SET counts too.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
              WHERE m.member IN ('credentialtrack_app'::regrole,
                                 'credentialtrack_rls'::regrole)) THEN
    RAISE EXCEPTION 'Assistant preflight: a database role is a member of another role'
      USING ERRCODE = '42501';
  END IF;

  -- 3. The same question asked the other way round, for every role there is.
  IF EXISTS (SELECT 1
               FROM pg_catalog.pg_roles r, pg_catalog.pg_roles other
              WHERE r.rolname IN ('credentialtrack_app', 'credentialtrack_rls')
                AND other.oid <> r.oid
                AND pg_catalog.pg_has_role(r.oid, other.oid, 'MEMBER')) THEN
    RAISE EXCEPTION 'Assistant preflight: a database role can become another role'
      USING ERRCODE = '42501';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "assistant_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"material_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"page" integer,
	"content" text NOT NULL,
	"search" "tsvector" GENERATED ALWAYS AS (to_tsvector('pg_catalog.english'::regconfig, content)) STORED NOT NULL,
	CONSTRAINT "assistant_chunks_position" CHECK ("assistant_chunks"."position" BETWEEN 1 AND 2000),
	CONSTRAINT "assistant_chunks_page" CHECK ("assistant_chunks"."page" IS NULL OR "assistant_chunks"."page" BETWEEN 1 AND 5000),
	CONSTRAINT "assistant_chunks_content" CHECK (char_length("assistant_chunks"."content") BETWEEN 1 AND 2000)
);
--> statement-breakpoint
CREATE TABLE "assistant_materials" (
	"organization_id" uuid NOT NULL,
	"material_id" uuid NOT NULL,
	"approved_by_user_id" uuid,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"claim_token" uuid,
	"claimed_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"failure_code" text,
	"chunk_count" integer,
	"finished_at" timestamp with time zone,
	CONSTRAINT "assistant_materials_pkey" PRIMARY KEY("organization_id","material_id"),
	CONSTRAINT "assistant_materials_attempts" CHECK ("assistant_materials"."attempts" BETWEEN 0 AND 3),
	CONSTRAINT "assistant_materials_failure_code" CHECK ("assistant_materials"."failure_code" IS NULL OR "assistant_materials"."failure_code" IN ('no_text', 'encrypted', 'broken_file', 'too_large', 'stale', 'storage_unavailable', 'database_unavailable', 'internal')),
	CONSTRAINT "assistant_materials_lifecycle" CHECK (("assistant_materials"."claim_token" IS NULL) = ("assistant_materials"."claimed_at" IS NULL) AND CASE "assistant_materials"."status"
         WHEN 'queued' THEN "assistant_materials"."claim_token" IS NULL AND "assistant_materials"."failure_code" IS NULL AND "assistant_materials"."chunk_count" IS NULL AND "assistant_materials"."finished_at" IS NULL
         WHEN 'reading' THEN "assistant_materials"."claim_token" IS NOT NULL AND "assistant_materials"."next_attempt_at" IS NULL AND "assistant_materials"."failure_code" IS NULL AND "assistant_materials"."chunk_count" IS NULL AND "assistant_materials"."finished_at" IS NULL
         WHEN 'ready' THEN "assistant_materials"."claim_token" IS NULL AND "assistant_materials"."next_attempt_at" IS NULL AND "assistant_materials"."failure_code" IS NULL AND "assistant_materials"."chunk_count" IS NOT NULL AND "assistant_materials"."chunk_count" BETWEEN 1 AND 2000 AND "assistant_materials"."finished_at" IS NOT NULL
         WHEN 'failed' THEN "assistant_materials"."claim_token" IS NULL AND "assistant_materials"."next_attempt_at" IS NULL AND "assistant_materials"."failure_code" IS NOT NULL AND "assistant_materials"."chunk_count" IS NULL AND "assistant_materials"."finished_at" IS NOT NULL
         ELSE false END)
);
--> statement-breakpoint
CREATE TABLE "assistant_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"result" text,
	"reason" text,
	"source_count" smallint,
	"duration_ms" integer,
	"input_tokens" integer,
	"output_tokens" integer,
	"model" text,
	CONSTRAINT "assistant_requests_result" CHECK (CASE WHEN "assistant_requests"."result" IS NULL THEN "assistant_requests"."reason" IS NULL AND "assistant_requests"."source_count" IS NULL AND "assistant_requests"."duration_ms" IS NULL
                 AND "assistant_requests"."input_tokens" IS NULL AND "assistant_requests"."output_tokens" IS NULL AND "assistant_requests"."model" IS NULL
            ELSE "assistant_requests"."result" IN ('answered', 'not_found', 'refused', 'failed') AND "assistant_requests"."source_count" IS NOT NULL AND "assistant_requests"."duration_ms" IS NOT NULL
                 AND ("assistant_requests"."result" = 'answered') = ("assistant_requests"."source_count" > 0)
                 AND CASE "assistant_requests"."result"
                      WHEN 'refused' THEN "assistant_requests"."reason" IS NOT NULL AND "assistant_requests"."reason" IN ('medical_advice', 'patient_data', 'credential_claim', 'personal_data', 'confidential', 'secret', 'not_checkable', 'model_refused', 'unsupported_answer')
                      WHEN 'failed' THEN "assistant_requests"."reason" IS NOT NULL AND "assistant_requests"."reason" IN ('search_failed', 'model_unavailable', 'model_timeout', 'invalid_reply')
                      ELSE "assistant_requests"."reason" IS NULL END END),
	CONSTRAINT "assistant_requests_numbers" CHECK ("assistant_requests"."source_count" BETWEEN 0 AND 20 AND "assistant_requests"."duration_ms" >= 0 AND "assistant_requests"."input_tokens" >= 0 AND "assistant_requests"."output_tokens" >= 0),
	CONSTRAINT "assistant_requests_model" CHECK ("assistant_requests"."model" ~ '^[a-z0-9.:-]{1,80}$')
);
--> statement-breakpoint
CREATE TABLE "assistant_settings" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- (Moved before the foreign keys: assistant_materials_material_fk needs this constraint.)
ALTER TABLE "materials" ADD CONSTRAINT "materials_organization_id_id_key" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "assistant_chunks" ADD CONSTRAINT "assistant_chunks_material_fk" FOREIGN KEY ("organization_id","material_id") REFERENCES "public"."assistant_materials"("organization_id","material_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_materials" ADD CONSTRAINT "assistant_materials_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_materials" ADD CONSTRAINT "assistant_materials_material_fk" FOREIGN KEY ("organization_id","material_id") REFERENCES "public"."materials"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_requests" ADD CONSTRAINT "assistant_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_requests" ADD CONSTRAINT "assistant_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_settings" ADD CONSTRAINT "assistant_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_chunks_position_key" ON "assistant_chunks" USING btree ("organization_id","material_id","position");--> statement-breakpoint
CREATE INDEX "assistant_chunks_search_idx" ON "assistant_chunks" USING gin ("search");--> statement-breakpoint
CREATE INDEX "assistant_materials_approved_by_idx" ON "assistant_materials" USING btree ("approved_by_user_id");--> statement-breakpoint
CREATE INDEX "assistant_materials_open_idx" ON "assistant_materials" USING btree ("approved_at") WHERE "assistant_materials"."status" IN ('queued', 'reading');--> statement-breakpoint
CREATE INDEX "assistant_requests_day_idx" ON "assistant_requests" USING btree ("organization_id","asked_at");--> statement-breakpoint
CREATE INDEX "assistant_requests_user_idx" ON "assistant_requests" USING btree ("user_id","asked_at");--> statement-breakpoint
CREATE INDEX "assistant_requests_asked_at_idx" ON "assistant_requests" USING btree ("asked_at");--> statement-breakpoint
-- =====================================================================================
-- Stage 14: the AI training assistant. Decisions A1 to A6, approved 2026-12-17.
-- Builds on 0058 (the migration before it). Changes no existing row, role or policy.
--
--   approval   assistant_materials: a row = this material is approved. Removing the approval
--              deletes the row and, with it, every piece of text. The row is also the job for the
--              worker that reads the file: queued -> reading -> ready | failed.
--   text       assistant_chunks: pieces of the file with their page and a full-text index.
--   switch     assistant_settings: off until an owner or admin switches it on.
--   questions  assistant_requests: one row per question. It is the log AND the daily count.
--
-- WHO MAY SEE WHICH TEXT is decided in app.assistant_search, at the moment of each question:
--   material approved and read, still 'available', and its program, course and module active;
--   learners: only what app.learner_can_view_material (0018) lets them open;
--   staff: every such material of their organization, as on the materials page.
-- So an archived material or an ended enrollment has an effect at once, without any clean-up.
--
-- LIMITS (A5): 20 questions per person and 500 per organization in one UTC day. A person who is a
-- member of two organizations has 20 in total, not 20 in each. Counting and saving happen under a
-- lock per organization and a lock per person, so simultaneous questions cannot pass a limit.
-- The search works only for a question that was counted, and only for 5 minutes.
--
-- PRIVACY (A4, A6): no function here stores a question or an answer, or repeats one in an error.
-- The app screens a question first and gives app.assistant_search single words in alphabetical
-- order, never the sentence (src/server/assistant/privacy.ts).
-- The log has codes from a fixed list, numbers and the model's name; its rules leave no room for
-- free text. The worker deletes rows older than 90 days (app.purge_assistant_requests).
--
-- ACCESS: forced row security on all four tables. The app role can read the approvals (staff,
-- own organization, without the worker's token) and nothing else; it cannot write any of them.
-- The worker uses the app role too, like the report exports (0036). Its four functions refuse to
-- run inside the session of a person, so no page or API request can reach them by mistake.
--
-- pgvector can replace the body of app.assistant_search later; nothing else depends on it.
-- =====================================================================================

-- ----------------------------------------------------------------------- privileges
REVOKE ALL ON public.assistant_settings, public.assistant_materials, public.assistant_chunks,
  public.assistant_requests FROM PUBLIC, credentialtrack_app;
GRANT SELECT (organization_id, material_id, approved_by_user_id, approved_at, status,
              failure_code, chunk_count, finished_at)
  ON public.assistant_materials TO credentialtrack_app;
GRANT SELECT, INSERT, UPDATE ON public.assistant_settings TO credentialtrack_rls;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.assistant_materials TO credentialtrack_rls;
GRANT SELECT, INSERT ON public.assistant_chunks TO credentialtrack_rls;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.assistant_requests TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.assistant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_materials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_materials FORCE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_chunks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_requests FORCE ROW LEVEL SECURITY;

-- The only policy for the app role: staff who manage programs see their own approvals.
CREATE POLICY assistant_materials_select ON public.assistant_materials
  FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
-- The functions below run as the helper role (same pattern as every other table).
CREATE POLICY rls_helper_all ON public.assistant_settings AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.assistant_materials AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.assistant_chunks AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.assistant_requests AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------- internal helpers
-- Not callable by the app role. Both limits and the day are defined here only.
CREATE FUNCTION app.assistant_limits(OUT per_user integer, OUT per_organization integer,
                                     OUT day_start timestamptz)
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT 20, 500, date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' $$;

-- Is the caller an active member of the session's organization, and is the assistant on there?
CREATE FUNCTION app.assistant_is_on(p_org_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT p_org_id = app.current_org_id()
           AND app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator', 'assessor',
                                                'learner']::public.member_role[])
           AND EXISTS (SELECT 1 FROM public.assistant_settings s
                        WHERE s.organization_id = p_org_id AND s.enabled) $$;

CREATE FUNCTION app.assistant_audit(p_org_id uuid, p_action text, p_target_type text,
                                    p_target_id uuid, p_details jsonb) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                         target_id, details)
        VALUES (p_org_id, app.current_user_id(), p_action, p_target_type, p_target_id::text,
                p_details) $$;

-- ------------------------------------------------------------------------ for staff
-- Switches the assistant on or off. Owners and admins only.
CREATE FUNCTION app.assistant_set_enabled(p_org_id uuid, p_enabled boolean) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id()
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin']::public.member_role[]) THEN
    RAISE EXCEPTION 'You cannot change the assistant' USING ERRCODE = '42501';
  END IF;
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'On or off is needed' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.assistant_settings AS s (organization_id, enabled)
  VALUES (p_org_id, p_enabled)
  ON CONFLICT (organization_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()
   WHERE s.enabled IS DISTINCT FROM EXCLUDED.enabled;
  IF FOUND THEN -- no audit entry when nothing changed
    PERFORM app.assistant_audit(p_org_id,
      CASE WHEN p_enabled THEN 'assistant.enabled' ELSE 'assistant.disabled' END,
      'organization', p_org_id, '{}'::jsonb);
  END IF;
END $$;

-- Approves a material, or starts the reading again after it failed. The person must confirm that
-- the file holds no personal, patient or confidential data (A4); the audit entry records it.
-- Returns the state, or NULL when the material does not exist here or is not available.
CREATE FUNCTION app.assistant_approve_material(p_org_id uuid, p_material_id uuid,
                                               p_confirmed boolean) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_mime text;
  v_status text;
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id()
     OR NOT app.has_org_role(p_org_id,
              ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'You cannot approve materials for the assistant' USING ERRCODE = '42501';
  END IF;
  IF p_confirmed IS NOT TRUE THEN
    RAISE EXCEPTION 'Please confirm that the material contains no personal data'
      USING ERRCODE = '23514';
  END IF;
  SELECT mt.mime_type INTO v_mime FROM public.materials mt
   WHERE mt.organization_id = p_org_id AND mt.id = p_material_id AND mt.status = 'available';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_mime NOT IN ('application/pdf',
       'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
       'application/vnd.openxmlformats-officedocument.presentationml.presentation') THEN
    RAISE EXCEPTION 'The assistant can read PDF, Word and PowerPoint files only'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.assistant_materials AS am (organization_id, material_id, approved_by_user_id)
  VALUES (p_org_id, p_material_id, app.current_user_id())
  ON CONFLICT (organization_id, material_id) DO UPDATE
     SET status = 'queued', attempts = 0, next_attempt_at = NULL, failure_code = NULL,
         finished_at = NULL, approved_at = now(), approved_by_user_id = EXCLUDED.approved_by_user_id
   WHERE am.status = 'failed'
  RETURNING am.status INTO v_status;
  IF v_status IS NOT NULL THEN
    PERFORM app.assistant_audit(p_org_id, 'assistant.material_approved', 'material',
                                p_material_id, '{"confirmedNoPersonalData": true}'::jsonb);
    RETURN v_status;
  END IF;
  -- Approved before: nothing changes.
  SELECT am.status INTO v_status FROM public.assistant_materials am
   WHERE am.organization_id = p_org_id AND am.material_id = p_material_id;
  RETURN v_status;
END $$;

-- Takes the approval back. Its text is deleted with it (foreign key). Also possible for a
-- material that is archived by now.
CREATE FUNCTION app.assistant_withdraw_material(p_org_id uuid, p_material_id uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id()
     OR NOT app.has_org_role(p_org_id,
              ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'You cannot approve materials for the assistant' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.assistant_materials am
   WHERE am.organization_id = p_org_id AND am.material_id = p_material_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM app.assistant_audit(p_org_id, 'assistant.material_withdrawn', 'material',
                              p_material_id, '{}'::jsonb);
  RETURN true;
END $$;

-- Totals of the last 30 days for owners and admins. Deliberately without persons.
CREATE FUNCTION app.assistant_usage(p_org_id uuid)
  RETURNS TABLE (result text, reason text, requests integer, input_tokens bigint,
                 output_tokens bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT coalesce(r.result, 'unfinished'), r.reason, count(*)::integer,
               coalesce(sum(r.input_tokens), 0)::bigint, coalesce(sum(r.output_tokens), 0)::bigint
          FROM public.assistant_requests r
         WHERE p_org_id = app.current_org_id()
           AND app.has_org_role(p_org_id, ARRAY['owner', 'admin']::public.member_role[])
           AND r.organization_id = p_org_id
           AND r.asked_at > now() - interval '30 days'
         GROUP BY 1, 2
         ORDER BY 3 DESC, 1, 2 $$;

-- -------------------------------------------------------------- for everyone who asks
-- For the page: is it on, and how many questions has the caller left today? No row: not a member.
CREATE FUNCTION app.assistant_status(p_org_id uuid)
  RETURNS TABLE (enabled boolean, questions_left integer)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT app.assistant_is_on(p_org_id),
               greatest(0, least(
                 l.per_user - (SELECT count(*) FROM public.assistant_requests r
                                WHERE r.user_id = app.current_user_id()
                                  AND r.asked_at >= l.day_start),
                 l.per_organization - (SELECT count(*) FROM public.assistant_requests r
                                        WHERE r.organization_id = p_org_id
                                          AND r.asked_at >= l.day_start)))::integer
          FROM app.assistant_limits() l
         WHERE p_org_id = app.current_org_id()
           AND app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator', 'assessor',
                                                'learner']::public.member_role[]) $$;

-- Step 1 of a question: checks the switch and both limits, and counts the question.
--   outcome 'ok' (with request_id) | 'disabled' | 'user_limit' | 'organization_limit'
-- Every started question counts, also a refused or failed one: each may have cost money.
-- The app must call this in a short transaction of its own, never open while the model works: the
-- locks last until the commit. Waiting for one ends with an error after 5 seconds. The order is
-- always organization, then person, and nothing is locked after that: so no deadlock.
CREATE FUNCTION app.assistant_start_question(p_org_id uuid)
  RETURNS TABLE (outcome text, request_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '5s'
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_limit record;
  v_mine integer;
  v_all integer;
  v_id uuid;
BEGIN
  IF app.assistant_is_on(p_org_id) IS NOT TRUE THEN
    RETURN QUERY SELECT 'disabled', NULL::uuid;
    RETURN;
  END IF;
  -- The count below must see the questions saved while this one waited for the lock.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Questions must be asked in a read committed transaction'
      USING ERRCODE = '0A000';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('credentialtrack.assistant.organization:' || p_org_id::text, 0));
  PERFORM pg_advisory_xact_lock(
    hashtextextended('credentialtrack.assistant.person:' || v_user::text, 0));

  SELECT * INTO v_limit FROM app.assistant_limits();
  -- In every organization of this person, not only here.
  SELECT count(*) INTO v_mine FROM public.assistant_requests r
   WHERE r.user_id = v_user AND r.asked_at >= v_limit.day_start;
  SELECT count(*) INTO v_all FROM public.assistant_requests r
   WHERE r.organization_id = p_org_id AND r.asked_at >= v_limit.day_start;
  IF v_mine >= v_limit.per_user THEN
    RETURN QUERY SELECT 'user_limit', NULL::uuid;
    RETURN;
  END IF;
  IF v_all >= v_limit.per_organization THEN
    RETURN QUERY SELECT 'organization_limit', NULL::uuid;
    RETURN;
  END IF;
  INSERT INTO public.assistant_requests (organization_id, user_id)
  VALUES (p_org_id, v_user) RETURNING id INTO v_id;
  RETURN QUERY SELECT 'ok', v_id;
END $$;

-- Step 2: up to 8 fitting pieces from the materials the CALLER may open right now. A piece fits
-- when it holds at least one of the search words (in any form of the word); the best come first.
-- Works only for the caller's own, counted, unfinished question of the last 5 minutes.
CREATE FUNCTION app.assistant_search(p_org_id uuid, p_request_id uuid, p_words text)
  RETURNS TABLE (chunk_id uuid, material_id uuid, material_title text, page integer, content text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_staff boolean;
  v_query tsquery;
BEGIN
  IF p_words IS NULL OR char_length(p_words) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'The search needs 1 to 500 characters' USING ERRCODE = '22023';
  END IF;
  IF app.assistant_is_on(p_org_id) IS NOT TRUE OR NOT EXISTS (
       SELECT 1 FROM public.assistant_requests r
        WHERE r.id = p_request_id AND r.organization_id = p_org_id
          AND r.user_id = app.current_user_id() AND r.result IS NULL
          AND r.asked_at > now() - interval '5 minutes') THEN
    RETURN;
  END IF;
  v_staff := app.has_org_role(p_org_id,
    ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]);
  -- plainto_tsquery makes safe search words and joins them with "and"; the search needs "or".
  v_query := plainto_tsquery('pg_catalog.english', p_words);
  IF numnode(v_query) = 0 THEN -- only words like "the" and "of"
    RETURN;
  END IF;
  v_query := replace(v_query::text, ' & ', ' | ')::tsquery;

  RETURN QUERY
    WITH allowed AS MATERIALIZED (
      SELECT mt.id, mt.title
        FROM public.assistant_materials am
        JOIN public.materials mt
          ON mt.organization_id = am.organization_id AND mt.id = am.material_id
        JOIN public.programs p
          ON p.organization_id = mt.organization_id AND p.id = mt.program_id
        JOIN public.courses co
          ON co.organization_id = mt.organization_id AND co.id = mt.course_id
        LEFT JOIN public.modules mo
          ON mo.organization_id = mt.organization_id AND mo.id = mt.module_id
       WHERE am.organization_id = p_org_id AND am.status = 'ready'
         AND mt.status = 'available' AND p.status = 'active' AND co.status = 'active'
         AND (mt.module_id IS NULL OR mo.status = 'active')
         AND (v_staff OR app.learner_can_view_material(p_org_id, mt.id)))
    SELECT c.id, c.material_id, a.title, c.page, c.content
      FROM allowed a
      JOIN public.assistant_chunks c ON c.organization_id = p_org_id AND c.material_id = a.id
     WHERE c.search @@ v_query
     ORDER BY ts_rank(c.search, v_query) DESC, c.material_id, c.position
     LIMIT 8;
END $$;

-- Step 3: the result, once. Codes and numbers only (table rules). The time is measured here.
CREATE FUNCTION app.assistant_finish_question(p_org_id uuid, p_request_id uuid, p_result text,
                                              p_reason text, p_source_count integer, p_model text,
                                              p_input_tokens integer, p_output_tokens integer)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_result IS NULL THEN
    RAISE EXCEPTION 'A result is needed' USING ERRCODE = '22023';
  END IF;
  UPDATE public.assistant_requests r
     SET result = p_result, reason = p_reason, source_count = p_source_count, model = p_model,
         input_tokens = p_input_tokens, output_tokens = p_output_tokens,
         duration_ms = least(3600000, greatest(0,
           extract(epoch FROM clock_timestamp() - r.asked_at) * 1000))::integer
   WHERE r.id = p_request_id AND r.organization_id = p_org_id
     AND p_org_id = app.current_org_id() AND r.user_id = app.current_user_id()
     AND r.result IS NULL;
  RETURN FOUND;
END $$;

-- ------------------------------------------------------------------------ for the worker
-- Saves a final failure with its audit entry. Internal.
CREATE FUNCTION app.assistant_mark_failed(p_org_id uuid, p_material_id uuid, p_code text)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE public.assistant_materials am
     SET status = 'failed', failure_code = p_code, finished_at = now(), claim_token = NULL,
         claimed_at = NULL
   WHERE am.organization_id = p_org_id AND am.material_id = p_material_id;
  PERFORM app.assistant_audit(p_org_id, 'assistant.material_failed', 'material', p_material_id,
                              jsonb_build_object('code', p_code));
END $$;

-- Gives ONE waiting material to the calling worker, or no row. Two workers never get the same
-- one (SKIP LOCKED). A worker has 10 minutes; after that another one may take over. After the
-- third try without a result the material counts as failed ("stale").
CREATE FUNCTION app.claim_assistant_material()
  RETURNS TABLE (organization_id uuid, material_id uuid, claim_token uuid, attempt integer,
                 storage_key text, mime_type text, size_bytes bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v record;
  v_token uuid := gen_random_uuid();
BEGIN
  IF app.current_user_id() IS NOT NULL OR app.current_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'For the worker only' USING ERRCODE = '42501';
  END IF;
  FOR v IN
    SELECT am.organization_id, am.material_id FROM public.assistant_materials am
     WHERE am.status = 'reading' AND am.attempts >= 3
       AND am.claimed_at < now() - interval '10 minutes'
     LIMIT 100 FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM app.assistant_mark_failed(v.organization_id, v.material_id, 'stale');
  END LOOP;

  SELECT am.organization_id, am.material_id, am.attempts + 1 AS attempt, mt.storage_key,
         mt.mime_type, mt.size_bytes
    INTO v
    FROM public.assistant_materials am
    JOIN public.materials mt
      ON mt.organization_id = am.organization_id AND mt.id = am.material_id
    JOIN public.organizations o ON o.id = am.organization_id
   WHERE o.status = 'active' AND mt.status = 'available'
     AND ((am.status = 'queued' AND (am.next_attempt_at IS NULL OR am.next_attempt_at <= now()))
          OR (am.status = 'reading' AND am.attempts < 3
              AND am.claimed_at < now() - interval '10 minutes'))
   ORDER BY am.approved_at, am.material_id
   LIMIT 1 FOR UPDATE OF am SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.assistant_materials am
     SET status = 'reading', attempts = v.attempt, claim_token = v_token, claimed_at = now(),
         next_attempt_at = NULL
   WHERE am.organization_id = v.organization_id AND am.material_id = v.material_id;
  RETURN QUERY SELECT v.organization_id, v.material_id, v_token, v.attempt, v.storage_key,
                      v.mime_type, v.size_bytes;
END $$;

-- Saves the text: p_chunks = [{"page": 3 | null, "content": "..."}, ...], in reading order.
-- false: the claim is too old, or the approval was taken back meanwhile. Then nothing is saved.
CREATE FUNCTION app.complete_assistant_material(p_org_id uuid, p_material_id uuid,
                                                p_claim_token uuid, p_chunks jsonb)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_count integer;
BEGIN
  IF app.current_user_id() IS NOT NULL OR app.current_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'For the worker only' USING ERRCODE = '42501';
  END IF;
  IF p_chunks IS NULL OR jsonb_typeof(p_chunks) <> 'array' THEN
    RAISE EXCEPTION 'The text must be a list' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.assistant_materials am
    WHERE am.organization_id = p_org_id AND am.material_id = p_material_id
      AND am.status = 'reading' AND am.claim_token = p_claim_token
      AND am.claimed_at >= now() - interval '10 minutes'
      FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.assistant_chunks (organization_id, material_id, position, page, content)
  SELECT p_org_id, p_material_id, x.n, (x.item ->> 'page')::integer, x.item ->> 'content'
    FROM jsonb_array_elements(p_chunks) WITH ORDINALITY AS x(item, n);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  UPDATE public.assistant_materials am
     SET status = 'ready', chunk_count = v_count, finished_at = now(), claim_token = NULL,
         claimed_at = NULL
   WHERE am.organization_id = p_org_id AND am.material_id = p_material_id;
  PERFORM app.assistant_audit(p_org_id, 'assistant.material_ready', 'material', p_material_id,
                              jsonb_build_object('pieces', v_count));
  RETURN true;
END $$;

-- Reports a problem. Short problems are tried again after 1 and 5 minutes, 3 tries in all.
-- Returns 'queued' or 'failed'; NULL when the claim is not the current one any more.
CREATE FUNCTION app.fail_assistant_material(p_org_id uuid, p_material_id uuid,
                                            p_claim_token uuid, p_code text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_attempts integer;
BEGIN
  IF app.current_user_id() IS NOT NULL OR app.current_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'For the worker only' USING ERRCODE = '42501';
  END IF;
  IF p_code IS NULL THEN
    RAISE EXCEPTION 'A code is needed' USING ERRCODE = '22023';
  END IF;
  SELECT am.attempts INTO v_attempts FROM public.assistant_materials am
   WHERE am.organization_id = p_org_id AND am.material_id = p_material_id
     AND am.status = 'reading' AND am.claim_token = p_claim_token
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_attempts < 3 AND p_code IN ('storage_unavailable', 'database_unavailable', 'internal') THEN
    UPDATE public.assistant_materials am
       SET status = 'queued', claim_token = NULL, claimed_at = NULL,
           next_attempt_at = now() + CASE v_attempts WHEN 1 THEN interval '1 minute'
                                                     ELSE interval '5 minutes' END
     WHERE am.organization_id = p_org_id AND am.material_id = p_material_id;
    RETURN 'queued';
  END IF;
  PERFORM app.assistant_mark_failed(p_org_id, p_material_id, p_code);
  RETURN 'failed';
END $$;

-- A6: deletes log rows older than 90 days, at most p_batch_size per call. Returns how many.
CREATE FUNCTION app.purge_assistant_requests(p_batch_size integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_count integer;
BEGIN
  IF app.current_user_id() IS NOT NULL OR app.current_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'For the worker only' USING ERRCODE = '42501';
  END IF;
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 10000' USING ERRCODE = '22023';
  END IF;
  -- MATERIALIZED: the rows are chosen exactly once, so one call never deletes more than a batch.
  WITH old AS MATERIALIZED (
    SELECT x.id FROM public.assistant_requests x
     WHERE x.asked_at < now() - interval '90 days'
     ORDER BY x.asked_at LIMIT p_batch_size FOR UPDATE SKIP LOCKED)
  DELETE FROM public.assistant_requests r USING old WHERE r.id = old.id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

-- ------------------------------------------------------------------------ who may call
REVOKE ALL ON FUNCTION app.assistant_limits(), app.assistant_is_on(uuid),
  app.assistant_audit(uuid, text, text, uuid, jsonb), app.assistant_set_enabled(uuid, boolean),
  app.assistant_approve_material(uuid, uuid, boolean),
  app.assistant_withdraw_material(uuid, uuid), app.assistant_usage(uuid),
  app.assistant_status(uuid), app.assistant_start_question(uuid),
  app.assistant_search(uuid, uuid, text),
  app.assistant_finish_question(uuid, uuid, text, text, integer, text, integer, integer),
  app.assistant_mark_failed(uuid, uuid, text), app.claim_assistant_material(),
  app.complete_assistant_material(uuid, uuid, uuid, jsonb),
  app.fail_assistant_material(uuid, uuid, uuid, text), app.purge_assistant_requests(integer)
  FROM PUBLIC;
-- Not granted: assistant_limits, assistant_is_on, assistant_audit, assistant_mark_failed.
GRANT EXECUTE ON FUNCTION app.assistant_set_enabled(uuid, boolean),
  app.assistant_approve_material(uuid, uuid, boolean),
  app.assistant_withdraw_material(uuid, uuid), app.assistant_usage(uuid),
  app.assistant_status(uuid), app.assistant_start_question(uuid),
  app.assistant_search(uuid, uuid, text),
  app.assistant_finish_question(uuid, uuid, text, text, integer, text, integer, integer),
  app.claim_assistant_material(), app.complete_assistant_material(uuid, uuid, uuid, jsonb),
  app.fail_assistant_material(uuid, uuid, uuid, text), app.purge_assistant_requests(integer)
  TO credentialtrack_app;

RESET ROLE;
