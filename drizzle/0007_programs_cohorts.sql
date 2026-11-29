CREATE TYPE "public"."cohort_status" AS ENUM('planned', 'active', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."program_status" AS ENUM('active', 'archived');--> statement-breakpoint
CREATE TABLE "cohorts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"program_id" uuid NOT NULL,
	"name" "citext" NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"status" "cohort_status" DEFAULT 'planned' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cohorts_name_valid" CHECK (char_length(btrim("cohorts"."name"::text)) BETWEEN 1 AND 200 AND "cohorts"."name"::text !~ '[[:cntrl:]]'),
	CONSTRAINT "cohorts_dates_ordered" CHECK ("cohorts"."end_date" >= "cohorts"."start_date")
);
--> statement-breakpoint
CREATE TABLE "programs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" "citext" NOT NULL,
	"code" "citext",
	"description" text,
	"status" "program_status" DEFAULT 'active' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "programs_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "programs_name_valid" CHECK (char_length(btrim("programs"."name"::text)) BETWEEN 1 AND 200 AND "programs"."name"::text !~ '[[:cntrl:]]'),
	CONSTRAINT "programs_code_valid" CHECK ("programs"."code" IS NULL OR (char_length(btrim("programs"."code"::text)) BETWEEN 1 AND 50 AND "programs"."code"::text !~ '[[:cntrl:]]')),
	CONSTRAINT "programs_description_length" CHECK ("programs"."description" IS NULL OR char_length("programs"."description") <= 2000)
);
--> statement-breakpoint
ALTER TABLE "cohorts" ADD CONSTRAINT "cohorts_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cohorts" ADD CONSTRAINT "cohorts_program_fk" FOREIGN KEY ("organization_id","program_id") REFERENCES "public"."programs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cohorts_program_name_key" ON "cohorts" USING btree ("organization_id","program_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "programs_organization_name_key" ON "programs" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "programs_organization_code_key" ON "programs" USING btree ("organization_id","code") WHERE "programs"."code" IS NOT NULL;--> statement-breakpoint
-- =====================================================================================
-- Security for programs and cohorts (Stage 6.5) - in the SAME migration as the tables.
-- Runs as credentialtrack_owner, inside the migration transaction.
--
-- Why one file: bootstrap.mts gives the app role DEFAULT PRIVILEGES (SELECT, INSERT, UPDATE,
-- DELETE) on every new table. If these tables were created in one migration and locked down
-- in a later one, they would briefly be fully accessible without row-level security.
--
-- Rules (must match src/server/authz/permissions.ts; tests/db/training-rls.test.ts checks):
--   view    programs:view / cohorts:view     owner, admin, coordinator, assessor
--   create  programs:manage / cohorts:manage owner, admin, coordinator
--   update  programs:manage / cohorts:manage owner, admin, coordinator
--   delete  nobody (no policy and no privilege): archive programs, cancel cohorts instead
-- Always only inside the organization in app.org_id, with an ACTIVE membership in an ACTIVE
-- organization (app.has_org_role). NO Platform Admin exception: admins see no training data.
-- =====================================================================================

-- ----------------------------------------------------------- app-role privileges
-- Replace the broad default grants with exactly what the app needs. organization_id,
-- program_id and created_by_user_id can never be changed (no UPDATE privilege on them).
REVOKE ALL ON public.programs, public.cohorts FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT ON public.programs, public.cohorts TO credentialtrack_app;
GRANT UPDATE (name, code, description, status) ON public.programs TO credentialtrack_app;
GRANT UPDATE (name, start_date, end_date, status) ON public.cohorts TO credentialtrack_app;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.programs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.programs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.cohorts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cohorts FORCE ROW LEVEL SECURITY;

CREATE POLICY programs_select ON public.programs FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY programs_insert ON public.programs FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND created_by_user_id = app.current_user_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
CREATE POLICY programs_update ON public.programs FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));

CREATE POLICY cohorts_select ON public.cohorts FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY cohorts_insert ON public.cohorts FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND created_by_user_id = app.current_user_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
CREATE POLICY cohorts_update ON public.cohorts FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));

-- ------------------------------------------------------------------- cohort rules
-- (Safe messages: src/server/errors.ts SAFE_RULE_MESSAGES maps these texts exactly.)
--   new cohort:        status 'planned' or 'active'; its program must not be archived
--   status changes:    planned -> active | cancelled;  active -> completed | cancelled
--   completed/cancelled cohorts are frozen: no further changes at all
-- Runs as the caller (SECURITY INVOKER), so it only reads programs the caller may see.
CREATE FUNCTION app.cohorts_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  v_program_status public.program_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('planned', 'active') THEN
      RAISE EXCEPTION 'A new cohort must start as planned or active' USING ERRCODE = '23514';
    END IF;
    -- FOR SHARE: archiving the program waits until this insert commits (no race in which a
    -- cohort appears under a program that was archived at the same moment).
    SELECT p.status INTO v_program_status FROM public.programs p
     WHERE p.organization_id = NEW.organization_id AND p.id = NEW.program_id
       FOR SHARE;
    -- Not found: the foreign key reports it (23503).
    IF v_program_status = 'archived' THEN
      RAISE EXCEPTION 'Archived programs cannot receive new cohorts' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.program_id IS DISTINCT FROM OLD.program_id THEN
    RAISE EXCEPTION 'organization_id and program_id cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Completed or cancelled cohorts cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT ((OLD.status = 'planned' AND NEW.status IN ('active', 'cancelled'))
           OR (OLD.status = 'active' AND NEW.status IN ('completed', 'cancelled'))) THEN
    RAISE EXCEPTION 'That cohort status change is not allowed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.cohorts_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cohorts_guard() TO credentialtrack_app;

-- ---------------------------------------------------------------------- triggers
-- Timestamps are always set by the database (existing helper from 0002).
CREATE TRIGGER programs_timestamps BEFORE INSERT OR UPDATE ON public.programs
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER cohorts_timestamps BEFORE INSERT OR UPDATE ON public.cohorts
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER cohorts_guard BEFORE INSERT OR UPDATE ON public.cohorts
  FOR EACH ROW EXECUTE FUNCTION app.cohorts_guard();
