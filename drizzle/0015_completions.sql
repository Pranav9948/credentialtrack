CREATE TYPE "public"."completion_status" AS ENUM('active', 'revoked');--> statement-breakpoint
CREATE TABLE "completions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"learner_user_id" uuid NOT NULL,
	"kind" "requirement_kind" NOT NULL,
	"course_id" uuid NOT NULL,
	"module_id" uuid,
	"status" "completion_status" DEFAULT 'active' NOT NULL,
	"note" text,
	"recorded_by_user_id" uuid,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_by_user_id" uuid,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "completions_shape" CHECK (("completions"."kind" = 'course' AND "completions"."module_id" IS NULL)
        OR ("completions"."kind" = 'module' AND "completions"."module_id" IS NOT NULL)),
	CONSTRAINT "completions_revocation" CHECK (("completions"."status" = 'active' AND "completions"."revoked_at" IS NULL AND "completions"."revoked_by_user_id" IS NULL)
        OR ("completions"."status" = 'revoked' AND "completions"."revoked_at" IS NOT NULL)),
	CONSTRAINT "completions_note_length" CHECK ("completions"."note" IS NULL OR char_length("completions"."note") BETWEEN 1 AND 1000)
);
--> statement-breakpoint
ALTER TABLE "completions" ADD CONSTRAINT "completions_recorded_by_user_id_users_id_fk" FOREIGN KEY ("recorded_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "completions" ADD CONSTRAINT "completions_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "completions" ADD CONSTRAINT "completions_enrollment_fk" FOREIGN KEY ("organization_id","enrollment_id","learner_user_id") REFERENCES "public"."enrollments"("organization_id","id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "completions" ADD CONSTRAINT "completions_course_fk" FOREIGN KEY ("organization_id","course_id") REFERENCES "public"."courses"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "completions" ADD CONSTRAINT "completions_module_fk" FOREIGN KEY ("organization_id","course_id","module_id") REFERENCES "public"."modules"("organization_id","course_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "completions_enrollment_idx" ON "completions" USING btree ("organization_id","enrollment_id","learner_user_id");--> statement-breakpoint
CREATE INDEX "completions_course_module_idx" ON "completions" USING btree ("organization_id","course_id","module_id");--> statement-breakpoint
CREATE UNIQUE INDEX "completions_active_course_key" ON "completions" USING btree ("organization_id","enrollment_id","course_id") WHERE "completions"."kind" = 'course' AND "completions"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "completions_active_module_key" ON "completions" USING btree ("organization_id","enrollment_id","module_id") WHERE "completions"."kind" = 'module' AND "completions"."status" = 'active';--> statement-breakpoint
-- =====================================================================================
-- Security for completions (Stage 8.2) - in the SAME migration as the table (the bootstrap
-- default privileges would otherwise leave it briefly open; see 0007).
--
-- Rules (must match src/server/authz/permissions.ts and the approved Stage 8 decisions):
--   view            owner, admin, coordinator, assessor (whole organization; decision D)
--                   + a learner sees the completions of THEIR OWN current enrollments
--   record / revoke owner, admin, coordinator: any enrollment of the organization
--                   assessor: only enrollments of cohorts where they are an ACTIVE trainer (C)
--   delete          nobody (no policy, no privilege): revoking keeps the row as history
-- Always only inside the organization in app.org_id, with an active membership in an active
-- organization (app.has_org_role). No Platform Admin exception.
--
-- Integrity (foreign keys above + guard below):
--   same organization AND same learner as the enrollment (completions_enrollment_fk);
--   course of the same organization AND of the cohort's program (guard); module of that course
--   (completions_module_fk); only ACTIVE enrollments, active courses/modules (guard);
--   at most one ACTIVE completion per enrollment and course/module (partial unique indexes).
-- Lock order: enrollment -> completion (the guard takes the enrollment FOR SHARE on insert,
-- so completing or withdrawing the enrollment cannot race with recording a completion).
-- =====================================================================================

-- ----------------------------------------------------------- app-role privileges
-- organization, enrollment, learner, kind, course, module, note and the recorded_* / revoked_*
-- columns can never be changed by the app: the only UPDATE is status (active -> revoked).
-- (Drizzle INSERTs list every column, so INSERT cannot be column-restricted; the guard sets
-- learner_user_id, recorded_*, revoked_* itself.)
REVOKE ALL ON public.completions FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT ON public.completions TO credentialtrack_app;
GRANT UPDATE (status) ON public.completions TO credentialtrack_app;

-- The guard (owned by the RLS helper role) reads courses and modules.
GRANT SELECT ON public.courses, public.modules TO credentialtrack_rls;

ALTER TABLE public.completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.completions FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------- functions
-- (Safe messages: src/server/errors.ts SAFE_RULE_MESSAGES maps these texts exactly.)
SET ROLE credentialtrack_rls;

-- May the CALLING user record or revoke completions for this enrollment?
-- Owner/admin/coordinator: yes (active membership). Assessor: only with an ACTIVE trainer
-- assignment to the enrollment's cohort (assignments end automatically when the person stops
-- being an active assessor - see 0013). Keep the assessor role in sync with app.is_trainer_role.
CREATE FUNCTION app.can_record_completion(p_org_id uuid, p_enrollment_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT p_org_id = app.current_org_id()
           AND (app.has_org_role(p_org_id,
                  ARRAY['owner', 'admin', 'coordinator']::public.member_role[])
                OR (app.has_org_role(p_org_id, ARRAY['assessor']::public.member_role[])
                    AND EXISTS (SELECT 1
                                  FROM public.enrollments e
                                  JOIN public.cohort_trainers t
                                    ON t.organization_id = e.organization_id
                                   AND t.cohort_id = e.cohort_id
                                 WHERE e.organization_id = p_org_id
                                   AND e.id = p_enrollment_id
                                   AND t.user_id = app.current_user_id()
                                   AND t.status = 'active'))) $$;

-- Lock the enrollment FIRST (lock order: enrollment -> completion) and return its status - for
-- the callers allowed to record/revoke completions on it (app.can_record_completion). NULL for
-- everyone else, and for unknown or other organizations' enrollments.
-- Why a function: a SELECT ... FOR SHARE by the app role must also pass the enrollments UPDATE
-- policy (owner/admin/coordinator only), so an assigned assessor could not take the lock.
-- Same pattern as app.lock_for_hours (0009). FOR SHARE: completing or withdrawing the
-- enrollment (FOR UPDATE / UPDATE) waits until this transaction ends, and vice versa.
CREATE FUNCTION app.lock_enrollment_for_completion(p_org_id uuid, p_enrollment_id uuid)
  RETURNS public.enrollment_status
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_status public.enrollment_status;
BEGIN
  IF NOT app.can_record_completion(p_org_id, p_enrollment_id) THEN
    RETURN NULL;
  END IF;
  SELECT e.status INTO v_status FROM public.enrollments e
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
     FOR SHARE;
  RETURN v_status; -- NULL when not found
END $$;

CREATE FUNCTION app.completions_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_enrollment record;
  v_course record;
  v_module_status public.program_status;
  v_enrollment_status public.enrollment_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'A new completion must be active' USING ERRCODE = '23514';
    END IF;
    IF NEW.kind NOT IN ('course', 'module') THEN
      RAISE EXCEPTION 'A completion must be for a course or a module' USING ERRCODE = '23514';
    END IF;
    -- Who and when always come from here, never from the statement.
    NEW.recorded_by_user_id := app.current_user_id();
    NEW.recorded_at := now();
    NEW.revoked_by_user_id := NULL;
    NEW.revoked_at := NULL;

    SELECT e.status, e.user_id, c.program_id INTO v_enrollment
      FROM public.enrollments e
      JOIN public.cohorts c ON c.organization_id = e.organization_id AND c.id = e.cohort_id
     WHERE e.organization_id = NEW.organization_id AND e.id = NEW.enrollment_id
       FOR SHARE OF e;
    -- Not found: the foreign key reports it (23503).
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
    -- The learner is always the enrollment's learner.
    NEW.learner_user_id := v_enrollment.user_id;
    IF v_enrollment.status <> 'active' THEN
      RAISE EXCEPTION 'Completions can only be recorded for active enrollments'
        USING ERRCODE = '23514';
    END IF;

    SELECT co.program_id, co.status INTO v_course FROM public.courses co
     WHERE co.organization_id = NEW.organization_id AND co.id = NEW.course_id;
    IF FOUND THEN
      IF v_course.program_id <> v_enrollment.program_id THEN
        RAISE EXCEPTION 'This course is not part of the cohort''s program' USING ERRCODE = '23514';
      END IF;
      IF v_course.status = 'archived' THEN
        RAISE EXCEPTION 'Archived courses cannot be completed' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.kind = 'module' THEN
      SELECT m.status INTO v_module_status FROM public.modules m
       WHERE m.organization_id = NEW.organization_id AND m.id = NEW.module_id;
      -- The module belongs to NEW.course_id: completions_module_fk.
      IF v_module_status = 'archived' THEN
        RAISE EXCEPTION 'Archived modules cannot be completed' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only active -> revoked; everything else is fixed.
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id
     OR NEW.learner_user_id IS DISTINCT FROM OLD.learner_user_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.course_id IS DISTINCT FROM OLD.course_id
     OR NEW.module_id IS DISTINCT FROM OLD.module_id
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.recorded_by_user_id IS DISTINCT FROM OLD.recorded_by_user_id
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
    RAISE EXCEPTION 'A completion''s details cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'Revoked completions cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'active' THEN
    -- Nothing changes (e.g. a no-op UPDATE).
    NEW.revoked_by_user_id := OLD.revoked_by_user_id;
    NEW.revoked_at := OLD.revoked_at;
    RETURN NEW;
  END IF;
  -- Completed or withdrawn enrollments are frozen, their completions too. FOR SHARE: a revoke
  -- cannot race with completing/withdrawing the enrollment (they take FOR UPDATE / UPDATE).
  -- The service already holds this lock (app.lock_enrollment_for_completion, taken BEFORE the
  -- completion row); for a direct UPDATE it is taken here. No deadlock is possible: the
  -- transactions that lock enrollments exclusively never lock completions.
  SELECT e.status INTO v_enrollment_status FROM public.enrollments e
   WHERE e.organization_id = NEW.organization_id AND e.id = NEW.enrollment_id
     FOR SHARE;
  IF v_enrollment_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Completions of completed or withdrawn enrollments cannot be changed'
      USING ERRCODE = '23514';
  END IF;
  NEW.revoked_by_user_id := app.current_user_id();
  NEW.revoked_at := now();
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.can_record_completion(uuid, uuid),
  app.lock_enrollment_for_completion(uuid, uuid), app.completions_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_record_completion(uuid, uuid),
  app.lock_enrollment_for_completion(uuid, uuid) TO credentialtrack_app;
GRANT EXECUTE ON FUNCTION app.completions_guard() TO credentialtrack_owner;
RESET ROLE;

-- ---------------------------------------------------------------------- policies
CREATE POLICY completions_select ON public.completions FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND (app.has_org_role(organization_id,
                ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
              -- A learner: only their own, current enrollments (same helper as their hours).
              OR (learner_user_id = app.current_user_id()
                  AND app.learner_can_view_hours(organization_id, enrollment_id))));
CREATE POLICY completions_insert ON public.completions FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND recorded_by_user_id = app.current_user_id()
              AND app.can_record_completion(organization_id, enrollment_id));
CREATE POLICY completions_update ON public.completions FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.can_record_completion(organization_id, enrollment_id))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.can_record_completion(organization_id, enrollment_id));
-- RLS helper role (0014): same access pattern as every other RLS table.
CREATE POLICY rls_helper_all ON public.completions AS PERMISSIVE FOR ALL TO credentialtrack_rls
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------- triggers
CREATE TRIGGER completions_guard BEFORE INSERT OR UPDATE ON public.completions
  FOR EACH ROW EXECUTE FUNCTION app.completions_guard();
CREATE TRIGGER completions_timestamps BEFORE INSERT OR UPDATE ON public.completions
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();