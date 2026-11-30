CREATE TABLE "cohort_trainers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"cohort_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" "program_status" DEFAULT 'active' NOT NULL,
	"assigned_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cohort_trainers" ADD CONSTRAINT "cohort_trainers_assigned_by_user_id_users_id_fk" FOREIGN KEY ("assigned_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cohort_trainers" ADD CONSTRAINT "cohort_trainers_cohort_fk" FOREIGN KEY ("organization_id","cohort_id") REFERENCES "public"."cohorts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cohort_trainers" ADD CONSTRAINT "cohort_trainers_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "public"."memberships"("organization_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cohort_trainers_cohort_idx" ON "cohort_trainers" USING btree ("organization_id","cohort_id","user_id");--> statement-breakpoint
CREATE INDEX "cohort_trainers_member_idx" ON "cohort_trainers" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cohort_trainers_active_key" ON "cohort_trainers" USING btree ("organization_id","cohort_id","user_id") WHERE "cohort_trainers"."status" = 'active';--> statement-breakpoint
-- =====================================================================================
-- Security for cohort trainers (Stage 7.6) - in the SAME migration as the table.
--
-- Rules (must match src/server/authz/permissions.ts):
--   view            cohorts:view     owner, admin, coordinator, assessor
--   assign / remove cohorts:manage   owner, admin, coordinator
--   delete          nobody directly: removing sets status 'archived'. Removing the MEMBER
--                   deletes their rows (foreign key cascade, like their membership).
-- Trainers: ACTIVE members whose role is a trainer role. Today that is only 'assessor'
-- (TRAINER_ROLES in src/server/db/schema.ts); a dedicated role is added in ONE place below.
-- Learners see nothing. No Platform Admin exception.
-- =====================================================================================

REVOKE ALL ON public.cohort_trainers FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT ON public.cohort_trainers TO credentialtrack_app;
GRANT UPDATE (status) ON public.cohort_trainers TO credentialtrack_app;

ALTER TABLE public.cohort_trainers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cohort_trainers FORCE ROW LEVEL SECURITY;

CREATE POLICY cohort_trainers_select ON public.cohort_trainers FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY cohort_trainers_insert ON public.cohort_trainers FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND assigned_by_user_id = app.current_user_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
CREATE POLICY cohort_trainers_update ON public.cohort_trainers FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));

-- ------------------------------------------------------------------- trainer roles
-- THE list of roles that may hold trainer duties (add 'trainer' here when it exists).
CREATE FUNCTION app.is_trainer_role(p_role public.member_role) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT p_role IN ('assessor'::public.member_role) $$;
REVOKE ALL ON FUNCTION app.is_trainer_role(public.member_role) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_trainer_role(public.member_role)
  TO credentialtrack_app, credentialtrack_rls;

-- ------------------------------------------------------------------------ guard
-- (Safe messages: src/server/errors.ts SAFE_RULE_MESSAGES maps these texts exactly.)
-- Serialized per (organization, user) with the role-change trigger below by an advisory lock,
-- so an assignment can never survive a concurrent role change. Lock order: membership row
-- (role change) -> trainer advisory lock; inserts take only the advisory lock.
CREATE FUNCTION app.cohort_trainers_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  v_role public.member_role;
  v_member_status text;
  v_cohort_status public.cohort_status;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
       OR NEW.cohort_id IS DISTINCT FROM OLD.cohort_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.assigned_by_user_id IS DISTINCT FROM OLD.assigned_by_user_id THEN
      RAISE EXCEPTION 'A trainer assignment cannot be moved' USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'archived' THEN
      RAISE EXCEPTION 'Removed trainer assignments cannot be changed' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status <> 'active' THEN
    RAISE EXCEPTION 'A new trainer assignment must be active' USING ERRCODE = '23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'credentialtrack.trainer:' || NEW.organization_id::text || ':' || NEW.user_id::text, 0));
  SELECT m.role, m.status::text INTO v_role, v_member_status FROM public.memberships m
   WHERE m.organization_id = NEW.organization_id AND m.user_id = NEW.user_id;
  -- Not a member at all: the foreign key reports it (23503).
  IF v_role IS NOT NULL AND (v_member_status <> 'active' OR NOT app.is_trainer_role(v_role)) THEN
    RAISE EXCEPTION 'Only active assessors can be assigned as trainers' USING ERRCODE = '23514';
  END IF;
  SELECT c.status INTO v_cohort_status FROM public.cohorts c
   WHERE c.organization_id = NEW.organization_id AND c.id = NEW.cohort_id;
  IF v_cohort_status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Trainers can only be assigned to planned or active cohorts'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.cohort_trainers_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cohort_trainers_guard() TO credentialtrack_app;

CREATE TRIGGER cohort_trainers_timestamps BEFORE INSERT OR UPDATE ON public.cohort_trainers
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER cohort_trainers_guard BEFORE INSERT OR UPDATE ON public.cohort_trainers
  FOR EACH ROW EXECUTE FUNCTION app.cohort_trainers_guard();

-- ------------------------------------------- role change / disable ends assignments
-- Trusted (SECURITY DEFINER, owned by credentialtrack_rls like the 0008 triggers): when a
-- member stops being an active trainer, their active assignments end, audited.
GRANT SELECT, UPDATE (status) ON public.cohort_trainers TO credentialtrack_rls;
SET ROLE credentialtrack_rls;
CREATE FUNCTION app.memberships_end_trainer_assignments() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  r record;
BEGIN
  IF NEW.status::text = 'active' AND app.is_trainer_role(NEW.role) THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'credentialtrack.trainer:' || NEW.organization_id::text || ':' || NEW.user_id::text, 0));
  FOR r IN
    UPDATE public.cohort_trainers t
       SET status = 'archived'
     WHERE t.organization_id = NEW.organization_id
       AND t.user_id = NEW.user_id
       AND t.status = 'active'
    RETURNING t.id, t.cohort_id
  LOOP
    INSERT INTO public.audit_events
      (organization_id, actor_user_id, action, target_type, target_id, details)
    VALUES (NEW.organization_id, app.current_user_id(), 'trainer.removed', 'cohort_trainer',
            r.id::text, jsonb_build_object('cohortId', r.cohort_id, 'userId', NEW.user_id,
                                           'reason', 'role_changed'));
  END LOOP;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.memberships_end_trainer_assignments() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.memberships_end_trainer_assignments() TO credentialtrack_owner;
RESET ROLE;

CREATE TRIGGER memberships_end_trainer_assignments AFTER UPDATE OF role, status
  ON public.memberships FOR EACH ROW
  WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION app.memberships_end_trainer_assignments();