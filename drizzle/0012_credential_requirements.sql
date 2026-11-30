CREATE TYPE "public"."requirement_kind" AS ENUM('min_hours', 'course', 'module');--> statement-breakpoint
CREATE TABLE "credential_requirements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"program_id" uuid NOT NULL,
	"kind" "requirement_kind" NOT NULL,
	"min_minutes" integer,
	"course_id" uuid,
	"module_id" uuid,
	"status" "program_status" DEFAULT 'active' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credential_requirements_shape" CHECK (("credential_requirements"."kind" = 'min_hours' AND "credential_requirements"."min_minutes" BETWEEN 1 AND 600000 AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL)
        OR ("credential_requirements"."kind" = 'course' AND "credential_requirements"."course_id" IS NOT NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."min_minutes" IS NULL)
        OR ("credential_requirements"."kind" = 'module' AND "credential_requirements"."course_id" IS NOT NULL AND "credential_requirements"."module_id" IS NOT NULL AND "credential_requirements"."min_minutes" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_organization_program_id_key" UNIQUE("organization_id","program_id","id");--> statement-breakpoint
ALTER TABLE "modules" ADD CONSTRAINT "modules_organization_course_id_key" UNIQUE("organization_id","course_id","id");--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_program_fk" FOREIGN KEY ("organization_id","program_id") REFERENCES "public"."programs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_course_fk" FOREIGN KEY ("organization_id","program_id","course_id") REFERENCES "public"."courses"("organization_id","program_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_module_fk" FOREIGN KEY ("organization_id","course_id","module_id") REFERENCES "public"."modules"("organization_id","course_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credential_requirements_program_idx" ON "credential_requirements" USING btree ("organization_id","program_id","course_id");--> statement-breakpoint
CREATE INDEX "credential_requirements_module_idx" ON "credential_requirements" USING btree ("organization_id","course_id","module_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credential_requirements_min_hours_key" ON "credential_requirements" USING btree ("organization_id","program_id") WHERE "credential_requirements"."kind" = 'min_hours' AND "credential_requirements"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "credential_requirements_course_key" ON "credential_requirements" USING btree ("organization_id","program_id","course_id") WHERE "credential_requirements"."kind" = 'course' AND "credential_requirements"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "credential_requirements_module_key" ON "credential_requirements" USING btree ("organization_id","program_id","module_id") WHERE "credential_requirements"."kind" = 'module' AND "credential_requirements"."status" = 'active';--> statement-breakpoint
-- =====================================================================================
-- Security for credential requirements (Stage 7.5) - in the SAME migration as the table.
--
-- Rules (same as programs; must match src/server/authz/permissions.ts):
--   view    programs:view    owner, admin, coordinator, assessor
--   add / change minimum / remove   programs:manage   owner, admin, coordinator
--   delete  nobody: removing sets status 'archived' (history kept)
-- Learners see none yet (eligibility is a later stage). No Platform Admin exception.
-- =====================================================================================

REVOKE ALL ON public.credential_requirements FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT ON public.credential_requirements TO credentialtrack_app;
GRANT UPDATE (min_minutes, status) ON public.credential_requirements TO credentialtrack_app;

ALTER TABLE public.credential_requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credential_requirements FORCE ROW LEVEL SECURITY;

CREATE POLICY credential_requirements_select ON public.credential_requirements
  FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY credential_requirements_insert ON public.credential_requirements
  FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND created_by_user_id = app.current_user_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
CREATE POLICY credential_requirements_update ON public.credential_requirements
  FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));

-- ------------------------------------------------------------------------ guard
-- (Safe messages: src/server/errors.ts SAFE_RULE_MESSAGES maps these texts exactly.)
--   identity (organization, program, kind, course, module) never changes
--   a new requirement must be active; removed requirements stay removed
--   new requirement: program active; its course (and module) active - archived courses and
--   modules are not available for new training activity
-- Lock order: program -> course -> module (FOR SHARE: archiving waits for this insert).
CREATE FUNCTION app.credential_requirements_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  v_status public.program_status;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
       OR NEW.program_id IS DISTINCT FROM OLD.program_id
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.course_id IS DISTINCT FROM OLD.course_id
       OR NEW.module_id IS DISTINCT FROM OLD.module_id THEN
      RAISE EXCEPTION 'A requirement''s program, kind and target cannot be changed'
        USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'archived' THEN
      RAISE EXCEPTION 'Removed requirements cannot be changed' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status <> 'active' THEN
    RAISE EXCEPTION 'A new requirement must be active' USING ERRCODE = '23514';
  END IF;
  SELECT p.status INTO v_status FROM public.programs p
   WHERE p.organization_id = NEW.organization_id AND p.id = NEW.program_id FOR SHARE;
  IF v_status = 'archived' THEN
    RAISE EXCEPTION 'Archived programs cannot receive new requirements' USING ERRCODE = '23514';
  END IF;
  IF NEW.course_id IS NOT NULL THEN
    SELECT c.status INTO v_status FROM public.courses c
     WHERE c.organization_id = NEW.organization_id AND c.id = NEW.course_id FOR SHARE;
    IF v_status = 'archived' THEN
      RAISE EXCEPTION 'Archived courses cannot be required' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.module_id IS NOT NULL THEN
    SELECT m.status INTO v_status FROM public.modules m
     WHERE m.organization_id = NEW.organization_id AND m.id = NEW.module_id FOR SHARE;
    IF v_status = 'archived' THEN
      RAISE EXCEPTION 'Archived modules cannot be required' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.credential_requirements_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.credential_requirements_guard() TO credentialtrack_app;

CREATE TRIGGER credential_requirements_timestamps BEFORE INSERT OR UPDATE
  ON public.credential_requirements FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER credential_requirements_guard BEFORE INSERT OR UPDATE
  ON public.credential_requirements FOR EACH ROW EXECUTE FUNCTION app.credential_requirements_guard();

-- ------------------------------------------- courses/modules in use cannot be archived
-- Replaces the 0011 guards (same rules) plus: archiving a course or module that an ACTIVE
-- requirement uses is refused (remove the requirement first). Requirement inserts take
-- FOR SHARE on the course/module, so the two cannot race.
CREATE OR REPLACE FUNCTION app.courses_guard() RETURNS trigger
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
    IF v_parent = 'archived' THEN
      RAISE EXCEPTION 'Archived programs cannot receive new or unarchived courses'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status = 'archived' AND OLD.status = 'active'
     AND EXISTS (SELECT 1 FROM public.credential_requirements r
                  WHERE r.organization_id = NEW.organization_id AND r.course_id = NEW.id
                    AND r.status = 'active') THEN
    RAISE EXCEPTION 'This course is used by a credential requirement. Remove the requirement first'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION app.modules_guard() RETURNS trigger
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
  IF TG_OP = 'UPDATE' AND NEW.status = 'archived' AND OLD.status = 'active'
     AND EXISTS (SELECT 1 FROM public.credential_requirements r
                  WHERE r.organization_id = NEW.organization_id AND r.module_id = NEW.id
                    AND r.status = 'active') THEN
    RAISE EXCEPTION 'This module is used by a credential requirement. Remove the requirement first'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;