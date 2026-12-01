CREATE TYPE "public"."material_status" AS ENUM('pending_upload', 'processing', 'available', 'rejected', 'archived');--> statement-breakpoint
CREATE TABLE "materials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"program_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"module_id" uuid,
	"title" text NOT NULL,
	"description" text,
	"status" "material_status" DEFAULT 'pending_upload' NOT NULL,
	"file_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text,
	"rejection_reason" text,
	"storage_key" text NOT NULL,
	"uploaded_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "materials_title_length" CHECK (char_length(btrim("materials"."title")) BETWEEN 1 AND 200),
	CONSTRAINT "materials_description_length" CHECK ("materials"."description" IS NULL OR char_length("materials"."description") BETWEEN 1 AND 2000),
	CONSTRAINT "materials_file_name" CHECK (char_length("materials"."file_name") BETWEEN 1 AND 255
        AND strpos("materials"."file_name", '/') = 0 AND strpos("materials"."file_name", chr(92)) = 0
        AND "materials"."file_name" !~ '[[:cntrl:]]'),
	CONSTRAINT "materials_mime_type" CHECK ("materials"."mime_type" IN ('application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'image/png', 'image/jpeg')),
	CONSTRAINT "materials_size" CHECK ("materials"."size_bytes" >= 1 AND "materials"."size_bytes" <= CASE WHEN "materials"."mime_type" IN ('image/png', 'image/jpeg') THEN 10485760 ELSE 26214400 END),
	CONSTRAINT "materials_sha256" CHECK ("materials"."sha256" IS NULL OR "materials"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "materials_storage_key" CHECK ("materials"."storage_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND split_part("materials"."storage_key", '/', 1) = "materials"."organization_id"::text),
	CONSTRAINT "materials_lifecycle" CHECK (("materials"."status" = 'rejected') = ("materials"."rejection_reason" IS NOT NULL)
        AND ("materials"."status" NOT IN ('available', 'archived') OR "materials"."sha256" IS NOT NULL)
        AND ("materials"."status" <> 'pending_upload' OR "materials"."sha256" IS NULL)),
	CONSTRAINT "materials_rejection_reason" CHECK ("materials"."rejection_reason" IS NULL OR (char_length("materials"."rejection_reason") <= 40
        AND "materials"."rejection_reason" ~ '^[a-z]+(-[a-z]+)*$'))
);
--> statement-breakpoint
ALTER TABLE "materials" ADD CONSTRAINT "materials_uploaded_by_user_id_users_id_fk" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "materials" ADD CONSTRAINT "materials_course_fk" FOREIGN KEY ("organization_id","program_id","course_id") REFERENCES "public"."courses"("organization_id","program_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "materials" ADD CONSTRAINT "materials_module_fk" FOREIGN KEY ("organization_id","course_id","module_id") REFERENCES "public"."modules"("organization_id","course_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "materials_program_course_idx" ON "materials" USING btree ("organization_id","program_id","course_id");--> statement-breakpoint
CREATE INDEX "materials_course_module_idx" ON "materials" USING btree ("organization_id","course_id","module_id");--> statement-breakpoint
CREATE UNIQUE INDEX "materials_storage_key_key" ON "materials" USING btree ("storage_key");
--> statement-breakpoint
-- =====================================================================================
-- Security for materials (Stage 9.2) - in the SAME migration as the table (the bootstrap
-- default privileges would otherwise leave it briefly open; see 0007).
--
-- Rules (must match src/server/authz/permissions.ts and the approved Stage 9 design):
--   view (row)       owner, admin, coordinator, assessor: every material of the organization
--                    learner: AVAILABLE materials of programs where they have an ACTIVE or
--                    COMPLETED enrollment (current membership), and only while the material's
--                    program, course and module are active (app.learner_can_view_material)
--   storage key      NEVER readable by the app role (column privilege). app.material_storage_key()
--                    returns it only to the same people, after the same checks.
--   add / change     owner, admin, coordinator (programs:manage)
--   delete           nobody (no policy, no privilege): archive or reject instead
-- Always only inside the organization in app.org_id, with an active membership in an active
-- organization (app.has_org_role). No Platform Admin exception.
--
-- Integrity (foreign keys above + guard below):
--   course of THIS organization AND program (materials_course_fk); module of THAT course
--   (materials_module_fk); only active programs/courses/modules receive new materials;
--   storage_key generated here ("<organization id>/<random uuid>"), unique, never changed;
--   file name, type and size fixed at insert; status only along
--     pending_upload -> processing -> available <-> archived, and pending/processing -> rejected.
-- Quota: 2 GiB per organization over all materials that are not rejected (pending uploads
--   reserve their declared size). Checked on INSERT under a per-organization advisory lock
--   (lock order: advisory material quota lock -> foreign-key checks), so two simultaneous
--   uploads cannot both pass; rows never grow afterwards (size is fixed).
-- =====================================================================================

-- ----------------------------------------------------------- app-role privileges
REVOKE ALL ON public.materials FROM PUBLIC, credentialtrack_app;
-- Every column EXCEPT storage_key. (So INSERT ... RETURNING and SELECT must name columns.)
GRANT SELECT (id, organization_id, program_id, course_id, module_id, title, description, status,
              file_name, mime_type, size_bytes, sha256, rejection_reason, uploaded_by_user_id,
              created_at, updated_at)
  ON public.materials TO credentialtrack_app;
-- Drizzle INSERTs list every column, so INSERT cannot be column-restricted; the guard sets
-- storage_key, uploaded_by_user_id, sha256 and rejection_reason itself.
GRANT INSERT ON public.materials TO credentialtrack_app;
GRANT UPDATE (title, description, status, sha256, rejection_reason)
  ON public.materials TO credentialtrack_app;

-- The guard and the helpers (owned by the RLS helper role) read these.
GRANT SELECT ON public.materials, public.programs, public.courses, public.modules,
  public.cohorts, public.enrollments TO credentialtrack_rls;

ALTER TABLE public.materials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.materials FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------- functions
-- (Safe messages: src/server/errors.ts SAFE_RULE_MESSAGES maps these texts exactly.)
SET ROLE credentialtrack_rls;

-- The storage quota per organization: 2 GiB (2 * 1024^3 bytes).
CREATE FUNCTION app.material_quota_bytes() RETURNS bigint
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT 2147483648::bigint $$;

-- May the CALLING learner see this material? Only an AVAILABLE material whose program, course
-- and (if set) module are active, in a program where the learner has an ACTIVE or COMPLETED
-- enrollment created during their CURRENT, active learner membership of an active organization
-- (same membership rule as app.learner_can_view_hours). Withdrawn enrollments give no access.
CREATE FUNCTION app.learner_can_view_material(p_org_id uuid, p_material_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (
           SELECT 1
             FROM public.materials mt
             JOIN public.programs p ON p.organization_id = mt.organization_id AND p.id = mt.program_id
             JOIN public.courses co ON co.organization_id = mt.organization_id AND co.id = mt.course_id
             LEFT JOIN public.modules mo
               ON mo.organization_id = mt.organization_id AND mo.id = mt.module_id
             JOIN public.cohorts c
               ON c.organization_id = mt.organization_id AND c.program_id = mt.program_id
             JOIN public.enrollments e ON e.organization_id = c.organization_id AND e.cohort_id = c.id
             JOIN public.memberships m ON m.organization_id = e.organization_id AND m.user_id = e.user_id
             JOIN public.organizations o ON o.id = mt.organization_id
            WHERE p_org_id = app.current_org_id()
              AND mt.organization_id = p_org_id
              AND mt.id = p_material_id
              AND mt.status = 'available'
              AND p.status = 'active'
              AND co.status = 'active'
              AND (mt.module_id IS NULL OR mo.status = 'active')
              AND e.user_id = app.current_user_id()
              AND e.status IN ('active', 'completed')
              AND e.created_at >= m.created_at
              AND m.status = 'active'
              AND m.role = 'learner'
              AND o.status = 'active') $$;

-- The internal storage key of a material - ONLY for someone who may access it right now: staff
-- of the organization (any status: uploads, processing, cleanup) or a learner who passes
-- app.learner_can_view_material (available only). NULL for everyone and everything else.
CREATE FUNCTION app.material_storage_key(p_org_id uuid, p_material_id uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT mt.storage_key
          FROM public.materials mt
         WHERE p_org_id = app.current_org_id()
           AND mt.organization_id = p_org_id
           AND mt.id = p_material_id
           AND (app.has_org_role(p_org_id,
                  ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
                OR app.learner_can_view_material(p_org_id, p_material_id)) $$;

CREATE FUNCTION app.materials_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_program_status public.program_status;
  v_course_status public.program_status;
  v_module_status public.program_status;
  v_used bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pending_upload' THEN
      RAISE EXCEPTION 'A new material must start as a pending upload' USING ERRCODE = '23514';
    END IF;
    -- Generated here, never chosen by the caller: a random key inside the organization's prefix.
    NEW.storage_key := NEW.organization_id::text || '/' || gen_random_uuid()::text;
    NEW.uploaded_by_user_id := app.current_user_id();
    NEW.sha256 := NULL;
    NEW.rejection_reason := NULL;

    SELECT p.status INTO v_program_status FROM public.programs p
     WHERE p.organization_id = NEW.organization_id AND p.id = NEW.program_id;
    IF v_program_status = 'archived' THEN
      RAISE EXCEPTION 'Archived programs cannot receive new materials' USING ERRCODE = '23514';
    END IF;
    SELECT co.status INTO v_course_status FROM public.courses co
     WHERE co.organization_id = NEW.organization_id AND co.id = NEW.course_id;
    IF v_course_status = 'archived' THEN
      RAISE EXCEPTION 'Archived courses cannot receive new materials' USING ERRCODE = '23514';
    END IF;
    IF NEW.module_id IS NOT NULL THEN
      SELECT mo.status INTO v_module_status FROM public.modules mo
       WHERE mo.organization_id = NEW.organization_id AND mo.id = NEW.module_id;
      IF v_module_status = 'archived' THEN
        RAISE EXCEPTION 'Archived modules cannot receive new materials' USING ERRCODE = '23514';
      END IF;
    END IF;
    -- (Unknown program/course/module: the foreign keys report it, 23503.)

    -- Quota, serialized per organization. Needs READ COMMITTED so the sum below (a new statement
    -- after the lock) sees uploads committed while we waited; anything else is refused rather
    -- than risk two uploads both passing.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Materials must be added in a read committed transaction'
        USING ERRCODE = '0A000';
    END IF;
    PERFORM pg_advisory_xact_lock(
      hashtextextended('credentialtrack.material_quota:' || NEW.organization_id::text, 0));
    SELECT COALESCE(sum(mt.size_bytes), 0) INTO v_used FROM public.materials mt
     WHERE mt.organization_id = NEW.organization_id AND mt.status <> 'rejected';
    IF v_used + NEW.size_bytes > app.material_quota_bytes() THEN
      RAISE EXCEPTION 'The organization''s storage limit has been reached' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: the file and where it belongs never change.
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.program_id IS DISTINCT FROM OLD.program_id
     OR NEW.course_id IS DISTINCT FROM OLD.course_id
     OR NEW.module_id IS DISTINCT FROM OLD.module_id
     OR NEW.file_name IS DISTINCT FROM OLD.file_name
     OR NEW.mime_type IS DISTINCT FROM OLD.mime_type
     OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
     OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
     OR NEW.uploaded_by_user_id IS DISTINCT FROM OLD.uploaded_by_user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'A material''s file details cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'rejected' THEN
    RAISE EXCEPTION 'Rejected materials cannot be changed' USING ERRCODE = '23514';
  END IF;
  -- The checksum is recorded once, while the file is being processed.
  IF NEW.sha256 IS DISTINCT FROM OLD.sha256
     AND (OLD.sha256 IS NOT NULL OR OLD.status <> 'processing') THEN
    RAISE EXCEPTION 'A material''s file details cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT ((OLD.status = 'pending_upload' AND NEW.status IN ('processing', 'rejected'))
           OR (OLD.status = 'processing' AND NEW.status IN ('available', 'rejected'))
           OR (OLD.status = 'available' AND NEW.status = 'archived')
           OR (OLD.status = 'archived' AND NEW.status = 'available')) THEN
    RAISE EXCEPTION 'This material status change is not allowed' USING ERRCODE = '23514';
  END IF;
  -- (A rejection reason is required exactly for 'rejected': materials_lifecycle.)
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.material_quota_bytes(), app.learner_can_view_material(uuid, uuid),
  app.material_storage_key(uuid, uuid), app.materials_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.material_quota_bytes(), app.learner_can_view_material(uuid, uuid),
  app.material_storage_key(uuid, uuid) TO credentialtrack_app;
GRANT EXECUTE ON FUNCTION app.materials_guard() TO credentialtrack_owner;
RESET ROLE;

-- ---------------------------------------------------------------------- policies
CREATE POLICY materials_select ON public.materials FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND (app.has_org_role(organization_id,
                ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
              OR (status = 'available' AND app.learner_can_view_material(organization_id, id))));
CREATE POLICY materials_insert ON public.materials FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND uploaded_by_user_id = app.current_user_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
CREATE POLICY materials_update ON public.materials FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
-- RLS helper role (0014): same access pattern as every other RLS table.
CREATE POLICY rls_helper_all ON public.materials AS PERMISSIVE FOR ALL TO credentialtrack_rls
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------- triggers
CREATE TRIGGER materials_guard BEFORE INSERT OR UPDATE ON public.materials
  FOR EACH ROW EXECUTE FUNCTION app.materials_guard();
CREATE TRIGGER materials_timestamps BEFORE INSERT OR UPDATE ON public.materials
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
