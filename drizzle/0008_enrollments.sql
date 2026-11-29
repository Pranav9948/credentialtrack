CREATE TYPE "public"."enrollment_status" AS ENUM('active', 'completed', 'withdrawn');--> statement-breakpoint
CREATE TYPE "public"."enrollment_withdrawal_reason" AS ENUM('staff', 'membership_removed', 'cohort_cancelled');--> statement-breakpoint
CREATE TABLE "enrollments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"cohort_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" "enrollment_status" DEFAULT 'active' NOT NULL,
	"enrolled_by_user_id" uuid,
	"completed_at" timestamp with time zone,
	"completed_by_user_id" uuid,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by_user_id" uuid,
	"withdrawal_reason" "enrollment_withdrawal_reason",
	"withdrawal_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enrollments_lifecycle" CHECK (("enrollments"."status" = 'active'
            AND "enrollments"."completed_at" IS NULL AND "enrollments"."completed_by_user_id" IS NULL
            AND "enrollments"."withdrawn_at" IS NULL AND "enrollments"."withdrawn_by_user_id" IS NULL
            AND "enrollments"."withdrawal_reason" IS NULL AND "enrollments"."withdrawal_note" IS NULL)
       OR ("enrollments"."status" = 'completed' AND "enrollments"."completed_at" IS NOT NULL
            AND "enrollments"."withdrawn_at" IS NULL AND "enrollments"."withdrawn_by_user_id" IS NULL
            AND "enrollments"."withdrawal_reason" IS NULL AND "enrollments"."withdrawal_note" IS NULL)
       OR ("enrollments"."status" = 'withdrawn' AND "enrollments"."withdrawn_at" IS NOT NULL
            AND "enrollments"."withdrawal_reason" IS NOT NULL
            AND "enrollments"."completed_at" IS NULL AND "enrollments"."completed_by_user_id" IS NULL)),
	CONSTRAINT "enrollments_note_length" CHECK ("enrollments"."withdrawal_note" IS NULL OR char_length("enrollments"."withdrawal_note") <= 500)
);
--> statement-breakpoint
-- (Moved before the foreign keys: enrollments_cohort_fk needs this unique constraint to exist.)
ALTER TABLE "cohorts" ADD CONSTRAINT "cohorts_organization_id_id_key" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_enrolled_by_user_id_users_id_fk" FOREIGN KEY ("enrolled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_completed_by_user_id_users_id_fk" FOREIGN KEY ("completed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_withdrawn_by_user_id_users_id_fk" FOREIGN KEY ("withdrawn_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_cohort_fk" FOREIGN KEY ("organization_id","cohort_id") REFERENCES "public"."cohorts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "enrollments_cohort_idx" ON "enrollments" USING btree ("organization_id","cohort_id");--> statement-breakpoint
CREATE UNIQUE INDEX "enrollments_open_learner_key" ON "enrollments" USING btree ("organization_id","cohort_id","user_id") WHERE "enrollments"."status" IN ('active', 'completed');--> statement-breakpoint
CREATE INDEX "enrollments_user_org_idx" ON "enrollments" USING btree ("user_id","organization_id");
--> statement-breakpoint
-- =====================================================================================
-- Security for enrollments (Stage 6.6) - in the SAME migration as the table (default
-- privileges would otherwise give the app role full access to the new table; see 0007).
-- Runs as credentialtrack_owner, inside the migration transaction.
--
-- Rules (must match src/server/authz/permissions.ts; tests/db/enrollments-rls.test.ts checks):
--   view all    enrollments:view   owner, admin, coordinator, assessor
--   view own    records:view-own   learner (own enrollments, every status = history)
--   enrol / withdraw / complete    learners:enroll  owner, admin, coordinator
--   delete      nobody (no policy and no privilege): enrollments are completed or withdrawn
-- Learners see a cohort and its program ONLY through an active or completed enrollment created
-- during their CURRENT membership (app.learner_can_access_cohort). NO Platform Admin exception.
-- =====================================================================================

-- --------------------------------------------------------------- app-role privileges
-- Table-level INSERT: Drizzle's INSERT lists every column (DEFAULT for unset ones), so
-- column-level INSERT privileges would refuse every insert. app.enrollments_guard() instead
-- refuses any new row that is not plain 'active' with empty completion/withdrawal fields.
-- UPDATE only on status and withdrawal_note: withdrawal_reason, *_at and *_by are set by the
-- database (guard trigger and the trusted automatic-withdrawal functions below).
REVOKE ALL ON public.enrollments FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT ON public.enrollments TO credentialtrack_app;
GRANT UPDATE (status, withdrawal_note) ON public.enrollments TO credentialtrack_app;

-- ---------------------------------------------- helper-role (definer) privileges
-- Only what the SECURITY DEFINER functions below need. The helper role cannot log in and the
-- app role cannot switch to it (db:check proves both).
GRANT SELECT ON public.enrollments, public.cohorts TO credentialtrack_rls;
GRANT UPDATE (status, withdrawal_reason) ON public.enrollments TO credentialtrack_rls;
GRANT INSERT ON public.audit_events TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enrollments FORCE ROW LEVEL SECURITY;

CREATE POLICY enrollments_select ON public.enrollments FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND (app.has_org_role(organization_id,
                ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
              OR (user_id = app.current_user_id()
                  AND app.has_org_role(organization_id, ARRAY['learner']::public.member_role[]))));
CREATE POLICY enrollments_insert ON public.enrollments FOR INSERT TO credentialtrack_app
  WITH CHECK (organization_id = app.current_org_id()
              AND enrolled_by_user_id = app.current_user_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));
CREATE POLICY enrollments_update ON public.enrollments FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id,
                    ARRAY['owner', 'admin', 'coordinator']::public.member_role[]));

-- ------------------------------------------------- definer helpers (owned by RLS role)
-- Fixed search_path; every table fully qualified. They answer only about the CALLING user, or
-- (is_active_learner) only to enrollment managers of the current organization, so they reveal
-- nothing to anyone else. The helper role bypasses RLS, so every query filters explicitly.
SET ROLE credentialtrack_rls;

-- Is p_user_id an active learner of the (active) organization? Only enrollment managers of the
-- current organization get an answer (everyone else: false).
CREATE FUNCTION app.is_active_learner(p_org_id uuid, p_user_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT p_org_id = app.current_org_id()
           AND app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[])
           AND EXISTS (SELECT 1 FROM public.memberships m
                       JOIN public.organizations o ON o.id = m.organization_id
                       WHERE m.organization_id = p_org_id
                         AND m.user_id = p_user_id
                         AND m.status = 'active'
                         AND m.role = 'learner'
                         AND o.status = 'active') $$;

-- May the CALLING learner see this cohort? Only through an active or completed enrollment that
-- was created during their CURRENT membership (enrollment.created_at >= membership.created_at):
-- withdrawn enrollments never give access, and nothing from an earlier membership does.
CREATE FUNCTION app.learner_can_access_cohort(p_org_id uuid, p_cohort_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.enrollments e
                       JOIN public.memberships m
                         ON m.organization_id = e.organization_id AND m.user_id = e.user_id
                       JOIN public.organizations o ON o.id = e.organization_id
                       WHERE e.organization_id = p_org_id
                         AND e.cohort_id = p_cohort_id
                         AND e.user_id = app.current_user_id()
                         AND e.status IN ('active', 'completed')
                         AND e.created_at >= m.created_at
                         AND m.status = 'active'
                         AND m.role = 'learner'
                         AND o.status = 'active') $$;

-- The same rule for a program: through any of its cohorts.
CREATE FUNCTION app.learner_can_access_program(p_org_id uuid, p_program_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.cohorts c
                       WHERE c.organization_id = p_org_id
                         AND c.program_id = p_program_id
                         AND app.learner_can_access_cohort(p_org_id, c.id)) $$;

-- Member removed (membership row deleted, by any path): withdraw ONLY that member's ACTIVE
-- enrollments in ONLY that organization; completed ones stay completed. One audit event per
-- enrollment, with the remover (app.user_id) as the actor.
CREATE FUNCTION app.memberships_withdraw_enrollments() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  r record;
BEGIN
  -- Organization being deleted (cascade): its enrollments are deleted too. Nothing to do, and
  -- no audit rows may point at the deleted organization.
  IF NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = OLD.organization_id) THEN
    RETURN NULL;
  END IF;
  -- Serialize with enrolling this learner in this organization (app.enrollments_guard).
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'credentialtrack.enrollment:' || OLD.organization_id::text || ':' || OLD.user_id::text, 0));
  FOR r IN
    UPDATE public.enrollments e
       SET status = 'withdrawn', withdrawal_reason = 'membership_removed'
     WHERE e.organization_id = OLD.organization_id
       AND e.user_id = OLD.user_id
       AND e.status = 'active'
    RETURNING e.id, e.cohort_id
  LOOP
    INSERT INTO public.audit_events
      (organization_id, actor_user_id, action, target_type, target_id, details)
    VALUES (OLD.organization_id, app.current_user_id(), 'enrollment.withdrawn', 'enrollment',
            r.id::text, jsonb_build_object('cohortId', r.cohort_id, 'userId', OLD.user_id,
                                           'reason', 'membership_removed'));
  END LOOP;
  RETURN NULL;
END $$;

-- Cohort cancelled: withdraw ONLY that cohort's ACTIVE enrollments (in its own organization).
CREATE FUNCTION app.cohorts_withdraw_on_cancel() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    UPDATE public.enrollments e
       SET status = 'withdrawn', withdrawal_reason = 'cohort_cancelled'
     WHERE e.organization_id = NEW.organization_id
       AND e.cohort_id = NEW.id
       AND e.status = 'active'
    RETURNING e.id, e.user_id
  LOOP
    INSERT INTO public.audit_events
      (organization_id, actor_user_id, action, target_type, target_id, details)
    VALUES (NEW.organization_id, app.current_user_id(), 'enrollment.withdrawn', 'enrollment',
            r.id::text, jsonb_build_object('cohortId', NEW.id, 'userId', r.user_id,
                                           'reason', 'cohort_cancelled'));
  END LOOP;
  RETURN NULL;
END $$;

-- EXECUTE: helpers for the app role (RLS policies and the guard call them as the user);
-- trigger functions for nobody but the migration owner (needed to attach the triggers).
REVOKE ALL ON FUNCTION app.is_active_learner(uuid, uuid), app.learner_can_access_cohort(uuid, uuid),
  app.learner_can_access_program(uuid, uuid), app.memberships_withdraw_enrollments(),
  app.cohorts_withdraw_on_cancel() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_active_learner(uuid, uuid), app.learner_can_access_cohort(uuid, uuid),
  app.learner_can_access_program(uuid, uuid) TO credentialtrack_app;
GRANT EXECUTE ON FUNCTION app.memberships_withdraw_enrollments(), app.cohorts_withdraw_on_cancel()
  TO credentialtrack_owner;
RESET ROLE;

-- ------------------------------------------- learner access to cohorts and programs
-- ADDITIONAL policies only (existing 0007 policies unchanged). PostgreSQL combines permissive
-- policies with OR, so staff access is unaffected.
CREATE POLICY cohorts_select_enrolled ON public.cohorts FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.learner_can_access_cohort(organization_id, id));
CREATE POLICY programs_select_enrolled ON public.programs FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.learner_can_access_program(organization_id, id));

-- ----------------------------------------------------------- enrollment guard
-- (Safe messages: src/server/errors.ts SAFE_RULE_MESSAGES maps these texts exactly.)
-- Runs as the caller (SECURITY INVOKER). current_user = 'credentialtrack_rls' only inside the
-- trusted automatic-withdrawal functions above.
CREATE FUNCTION app.enrollments_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  v_cohort_status public.cohort_status;
  v_program_status public.program_status;
  v_trusted boolean := current_user = 'credentialtrack_rls';
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active'
       OR NEW.completed_at IS NOT NULL OR NEW.completed_by_user_id IS NOT NULL
       OR NEW.withdrawn_at IS NOT NULL OR NEW.withdrawn_by_user_id IS NOT NULL
       OR NEW.withdrawal_reason IS NOT NULL OR NEW.withdrawal_note IS NOT NULL THEN
      RAISE EXCEPTION 'A new enrollment must be active' USING ERRCODE = '23514';
    END IF;
    -- Serialize with removing this learner from this organization (memberships trigger).
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'credentialtrack.enrollment:' || NEW.organization_id::text || ':' || NEW.user_id::text, 0));
    IF NOT app.is_active_learner(NEW.organization_id, NEW.user_id) THEN
      RAISE EXCEPTION 'Only learners can be enrolled' USING ERRCODE = '23514';
    END IF;
    -- FOR SHARE on the cohort row: a cancellation waits until this insert commits, and then
    -- withdraws the new enrollment. The program status is read in the same query.
    SELECT c.status, p.status INTO v_cohort_status, v_program_status
      FROM public.cohorts c
      JOIN public.programs p ON p.organization_id = c.organization_id AND p.id = c.program_id
     WHERE c.organization_id = NEW.organization_id AND c.id = NEW.cohort_id
       FOR SHARE OF c;
    IF NOT FOUND THEN
      RETURN NEW; -- the foreign key reports it (23503)
    END IF;
    IF v_cohort_status NOT IN ('planned', 'active') THEN
      RAISE EXCEPTION 'This cohort is not open for new enrollments' USING ERRCODE = '23514';
    END IF;
    IF v_program_status = 'archived' THEN
      RAISE EXCEPTION 'Archived programs cannot receive new enrollments' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.cohort_id IS DISTINCT FROM OLD.cohort_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.enrolled_by_user_id IS DISTINCT FROM OLD.enrolled_by_user_id THEN
    RAISE EXCEPTION 'Enrollment ownership cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.status IN ('completed', 'withdrawn') THEN
    RAISE EXCEPTION 'Completed or withdrawn enrollments cannot be changed' USING ERRCODE = '23514';
  END IF;
  -- Lifecycle fields always come from here, never from the statement.
  NEW.completed_at := OLD.completed_at;
  NEW.completed_by_user_id := OLD.completed_by_user_id;
  NEW.withdrawn_at := OLD.withdrawn_at;
  NEW.withdrawn_by_user_id := OLD.withdrawn_by_user_id;

  IF NEW.status = 'active' THEN
    IF NEW.withdrawal_note IS DISTINCT FROM OLD.withdrawal_note
       OR NEW.withdrawal_reason IS DISTINCT FROM OLD.withdrawal_reason THEN
      RAISE EXCEPTION 'Withdrawal details can only be set when withdrawing' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.status = 'completed' THEN
    IF NEW.withdrawal_note IS NOT NULL OR NEW.withdrawal_reason IS NOT NULL THEN
      RAISE EXCEPTION 'Withdrawal details can only be set when withdrawing' USING ERRCODE = '23514';
    END IF;
    NEW.completed_at := now();
    NEW.completed_by_user_id := app.current_user_id();
  ELSIF NEW.status = 'withdrawn' THEN
    -- Only the trusted functions may give a reason other than 'staff' (the app role has no
    -- UPDATE privilege on withdrawal_reason at all; this is the second lock).
    IF NOT v_trusted THEN
      IF NEW.withdrawal_reason IS NOT NULL AND NEW.withdrawal_reason <> 'staff' THEN
        RAISE EXCEPTION 'Only the database can set an automatic withdrawal reason'
          USING ERRCODE = '42501';
      END IF;
      NEW.withdrawal_reason := 'staff';
    ELSIF NEW.withdrawal_reason IS NULL THEN
      NEW.withdrawal_reason := 'staff';
    END IF;
    NEW.withdrawn_at := now();
    NEW.withdrawn_by_user_id := app.current_user_id();
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.enrollments_guard() FROM PUBLIC;

-- ---------------------------------------------------------------------- triggers
CREATE TRIGGER enrollments_timestamps BEFORE INSERT OR UPDATE ON public.enrollments
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER enrollments_guard BEFORE INSERT OR UPDATE ON public.enrollments
  FOR EACH ROW EXECUTE FUNCTION app.enrollments_guard();
CREATE TRIGGER memberships_withdraw_enrollments AFTER DELETE ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION app.memberships_withdraw_enrollments();
CREATE TRIGGER cohorts_withdraw_on_cancel AFTER UPDATE OF status ON public.cohorts
  FOR EACH ROW WHEN (NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION app.cohorts_withdraw_on_cancel();
