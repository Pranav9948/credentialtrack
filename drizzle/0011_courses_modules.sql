CREATE TABLE "courses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"program_id" uuid NOT NULL,
	"name" "citext" NOT NULL,
	"code" "citext",
	"description" text,
	"position" integer NOT NULL,
	"status" "program_status" DEFAULT 'active' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "courses_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "courses_name_valid" CHECK (char_length(btrim("courses"."name"::text)) BETWEEN 1 AND 200 AND "courses"."name"::text !~ '[[:cntrl:]]'),
	CONSTRAINT "courses_code_valid" CHECK ("courses"."code" IS NULL OR (char_length(btrim("courses"."code"::text)) BETWEEN 1 AND 50 AND "courses"."code"::text !~ '[[:cntrl:]]')),
	CONSTRAINT "courses_description_length" CHECK ("courses"."description" IS NULL OR char_length("courses"."description") <= 2000),
	CONSTRAINT "courses_position_valid" CHECK ("courses"."position" BETWEEN 0 AND 9999)
);
--> statement-breakpoint
CREATE TABLE "modules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"name" "citext" NOT NULL,
	"description" text,
	"position" integer NOT NULL,
	"status" "program_status" DEFAULT 'active' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modules_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "modules_name_valid" CHECK (char_length(btrim("modules"."name"::text)) BETWEEN 1 AND 200 AND "modules"."name"::text !~ '[[:cntrl:]]'),
	CONSTRAINT "modules_description_length" CHECK ("modules"."description" IS NULL OR char_length("modules"."description") <= 2000),
	CONSTRAINT "modules_position_valid" CHECK ("modules"."position" BETWEEN 0 AND 9999)
);
--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_program_fk" FOREIGN KEY ("organization_id","program_id") REFERENCES "public"."programs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modules" ADD CONSTRAINT "modules_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modules" ADD CONSTRAINT "modules_course_fk" FOREIGN KEY ("organization_id","course_id") REFERENCES "public"."courses"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "courses_program_name_key" ON "courses" USING btree ("organization_id","program_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "courses_program_code_key" ON "courses" USING btree ("organization_id","program_id","code") WHERE "courses"."code" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "modules_course_name_key" ON "modules" USING btree ("organization_id","course_id","name");--> statement-breakpoint
-- =====================================================================================
-- Security for courses and modules (Stage 7.4) - in the SAME migration as the tables (the
-- bootstrap default privileges would otherwise leave them briefly open; see 0007).
--
-- Rules (same as programs; must match src/server/authz/permissions.ts):
--   view    programs:view    owner, admin, coordinator, assessor
--   create  programs:manage  owner, admin, coordinator
--   update  programs:manage  owner, admin, coordinator
--   delete  nobody (no policy, no privilege): archive instead
-- Learners see no courses or modules (yet). No Platform Admin exception.
-- =====================================================================================

-- ----------------------------------------------------------------- order constraints
-- Positions are unique per parent. DEFERRABLE so a reorder can rewrite all positions in one
-- transaction; checked at commit.
ALTER TABLE public.courses ADD CONSTRAINT courses_program_position_key
  UNIQUE (organization_id, program_id, position) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE public.modules ADD CONSTRAINT modules_course_position_key
  UNIQUE (organization_id, course_id, position) DEFERRABLE INITIALLY DEFERRED;

-- ----------------------------------------------------------- app-role privileges
-- organization_id, program_id/course_id and created_by_user_id can never be changed.
REVOKE ALL ON public.courses, public.modules FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT ON public.courses, public.modules TO credentialtrack_app;
GRANT UPDATE (name, code, description, position, status) ON public.courses TO credentialtrack_app;
GRANT UPDATE (name, description, position, status) ON public.modules TO credentialtrack_app;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.courses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.courses FORCE ROW LEVEL SECURITY;
ALTER TABLE public.modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.modules FORCE ROW LEVEL SECURITY;

CREATE POLICY courses_select ON public.courses FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY courses_insert ON public.courses FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND created_by_user_id = app.current_user_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
CREATE POLICY courses_update ON public.courses FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));

CREATE POLICY modules_select ON public.modules FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY modules_insert ON public.modules FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND created_by_user_id = app.current_user_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
CREATE POLICY modules_update ON public.modules FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));

-- ------------------------------------------------------------------------ guards
-- (Safe messages: src/server/errors.ts SAFE_RULE_MESSAGES maps these texts exactly.)
--   a new course or module must be active
--   new or unarchived course: its program must be active
--   new or unarchived module: its course must be active
--   organization and parent never change
-- SECURITY INVOKER: only reads parents the caller may see. FOR SHARE: archiving the parent
-- waits for this insert/unarchive to commit (no race).
CREATE FUNCTION app.courses_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  v_parent public.program_status;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.organization_id IS DISTINCT FROM OLD.organization_id
                           OR NEW.program_id IS DISTINCT FROM OLD.program_id) THEN
    RAISE EXCEPTION 'organization_id and program_id cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.status <> 'active' THEN
    RAISE EXCEPTION 'A new course or module must be active' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'active' AND (TG_OP = 'INSERT' OR OLD.status = 'archived') THEN
    SELECT p.status INTO v_parent FROM public.programs p
     WHERE p.organization_id = NEW.organization_id AND p.id = NEW.program_id
       FOR SHARE;
    -- Not found: the foreign key reports it (23503).
    IF v_parent = 'archived' THEN
      RAISE EXCEPTION 'Archived programs cannot receive new or unarchived courses'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.courses_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.courses_guard() TO credentialtrack_app;

CREATE FUNCTION app.modules_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  v_parent public.program_status;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.organization_id IS DISTINCT FROM OLD.organization_id
                           OR NEW.course_id IS DISTINCT FROM OLD.course_id) THEN
    RAISE EXCEPTION 'organization_id and course_id cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.status <> 'active' THEN
    RAISE EXCEPTION 'A new course or module must be active' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'active' AND (TG_OP = 'INSERT' OR OLD.status = 'archived') THEN
    SELECT c.status INTO v_parent FROM public.courses c
     WHERE c.organization_id = NEW.organization_id AND c.id = NEW.course_id
       FOR SHARE;
    IF v_parent = 'archived' THEN
      RAISE EXCEPTION 'Archived courses cannot receive new or unarchived modules'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.modules_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.modules_guard() TO credentialtrack_app;

-- ---------------------------------------------------------------------- triggers
CREATE TRIGGER courses_timestamps BEFORE INSERT OR UPDATE ON public.courses
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER modules_timestamps BEFORE INSERT OR UPDATE ON public.modules
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER courses_guard BEFORE INSERT OR UPDATE ON public.courses
  FOR EACH ROW EXECUTE FUNCTION app.courses_guard();
CREATE TRIGGER modules_guard BEFORE INSERT OR UPDATE ON public.modules
  FOR EACH ROW EXECUTE FUNCTION app.modules_guard();