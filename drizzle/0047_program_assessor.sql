ALTER TABLE "programs" ADD COLUMN "assessor_user_id" uuid;--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_assessor_user_id_users_id_fk" FOREIGN KEY ("assessor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "programs_assessor_user_id_idx" ON "programs" USING btree ("assessor_user_id");--> statement-breakpoint
-- =====================================================================================
-- Stage 13.1: each program can name its ASSESSOR (user decision, 2026-12-13).
--
--   * A new assessment request goes to the program's assessor. Without one, to the cohort's
--     trainers; without those, to the owners, admins and coordinators (as in 0046).
--   * The program's assessor may assess every learner of the program (questions and marks),
--     like a cohort trainer - so app.can_record_assessment includes them.
--   * Only an active assessor of the organization can be chosen (checked here; the app checks
--     first for a clear message). A removed member or changed role simply stops counting.
--   * Choosing or changing the assessor notifies them of requests still waiting for questions.
-- =====================================================================================

-- The app sets the assessor on the program page (same RLS policy as the other program fields).
GRANT UPDATE (assessor_user_id) ON public.programs TO credentialtrack_app;

SET ROLE credentialtrack_rls;

-- Is this user an ACTIVE assessor of the organization?
CREATE FUNCTION app.is_active_assessor(p_org_id uuid, p_user_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.memberships m
                        WHERE m.organization_id = p_org_id AND m.user_id = p_user_id
                          AND m.status = 'active' AND m.role = 'assessor') $$;

-- BEFORE INSERT / UPDATE OF assessor_user_id: only an active assessor of the same organization.
CREATE FUNCTION app.programs_assessor_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.assessor_user_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.assessor_user_id IS DISTINCT FROM OLD.assessor_user_id)
     AND NOT app.is_active_assessor(NEW.organization_id, NEW.assessor_user_id) THEN
    RAISE EXCEPTION 'Only active assessors can be chosen as the program''s assessor'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- AFTER UPDATE OF assessor_user_id: tell the new assessor about requests still waiting for
-- questions (they were sent to someone else before).
CREATE FUNCTION app.programs_assessor_notify() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_req record;
BEGIN
  IF NEW.assessor_user_id IS NULL
     OR NEW.assessor_user_id IS NOT DISTINCT FROM OLD.assessor_user_id THEN
    RETURN NULL;
  END IF;
  FOR v_req IN
    SELECT q.id, q.learner_user_id FROM public.assessment_requests q
     WHERE q.organization_id = NEW.organization_id AND q.program_id = NEW.id
       AND q.status = 'requested' AND q.learner_user_id IS DISTINCT FROM NEW.assessor_user_id
     ORDER BY q.requested_at, q.id
  LOOP
    PERFORM app.notify(NEW.organization_id, NEW.assessor_user_id, 'assessment_requested',
                       app.person_label(v_req.learner_user_id) || ' finished the courses of '
                         || app.program_label(NEW.organization_id, NEW.id)
                         || ' and asked for an assessment',
                       v_req.id);
  END LOOP;
  RETURN NULL;
END $$;

-- Who may assess this enrollment: managers; assessors who train its cohort (0027); and now the
-- program's assessor.
CREATE OR REPLACE FUNCTION app.can_record_assessment(p_org_id uuid, p_enrollment_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT p_org_id = app.current_org_id()
           AND EXISTS (SELECT 1 FROM public.enrollments e0
                        WHERE e0.organization_id = p_org_id AND e0.id = p_enrollment_id)
           AND (app.has_org_role(p_org_id,
                  ARRAY['owner', 'admin', 'coordinator']::public.member_role[])
                OR (app.has_org_role(p_org_id, ARRAY['assessor']::public.member_role[])
                    AND (EXISTS (SELECT 1
                                   FROM public.enrollments e
                                   JOIN public.cohort_trainers t
                                     ON t.organization_id = e.organization_id
                                    AND t.cohort_id = e.cohort_id
                                  WHERE e.organization_id = p_org_id
                                    AND e.id = p_enrollment_id
                                    AND t.user_id = app.current_user_id()
                                    AND t.status = 'active')
                         OR EXISTS (SELECT 1
                                      FROM public.enrollments e
                                      JOIN public.cohorts k
                                        ON k.organization_id = e.organization_id
                                       AND k.id = e.cohort_id
                                      JOIN public.programs p
                                        ON p.organization_id = k.organization_id
                                       AND p.id = k.program_id
                                     WHERE e.organization_id = p_org_id
                                       AND e.id = p_enrollment_id
                                       AND p.assessor_user_id = app.current_user_id())))) $$;

-- Who is notified of a new request: the program's assessor; else the cohort's trainers; else
-- the managers. Never the learner.
CREATE OR REPLACE FUNCTION app.assessment_request_staff(p_org_id uuid, p_enrollment_id uuid)
  RETURNS SETOF uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_learner uuid;
  v_assessor uuid;
  v_found boolean := false;
  v_user uuid;
BEGIN
  SELECT e.user_id, p.assessor_user_id INTO v_learner, v_assessor
    FROM public.enrollments e
    JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
    JOIN public.programs p ON p.organization_id = k.organization_id AND p.id = k.program_id
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id;
  IF v_assessor IS NOT NULL AND v_assessor IS DISTINCT FROM v_learner
     AND app.is_active_assessor(p_org_id, v_assessor) THEN
    RETURN NEXT v_assessor;
    RETURN;
  END IF;
  FOR v_user IN
    SELECT DISTINCT t.user_id
      FROM public.enrollments e
      JOIN public.cohort_trainers t
        ON t.organization_id = e.organization_id AND t.cohort_id = e.cohort_id
      JOIN public.memberships m
        ON m.organization_id = t.organization_id AND m.user_id = t.user_id
     WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
       AND t.status = 'active' AND m.status = 'active' AND m.role = 'assessor'
       AND t.user_id IS DISTINCT FROM v_learner
  LOOP
    v_found := true;
    RETURN NEXT v_user;
  END LOOP;
  IF NOT v_found THEN
    RETURN QUERY
      SELECT m.user_id FROM public.memberships m
       WHERE m.organization_id = p_org_id AND m.status = 'active'
         AND m.role IN ('owner', 'admin', 'coordinator')
         AND m.user_id IS DISTINCT FROM v_learner;
  END IF;
END $$;

REVOKE ALL ON FUNCTION app.is_active_assessor(uuid, uuid), app.programs_assessor_guard(),
  app.programs_assessor_notify() FROM PUBLIC;
-- The owner role attaches the triggers below.
GRANT EXECUTE ON FUNCTION app.programs_assessor_guard(), app.programs_assessor_notify()
  TO credentialtrack_owner;

RESET ROLE;

CREATE TRIGGER programs_assessor_guard BEFORE INSERT OR UPDATE OF assessor_user_id
  ON public.programs FOR EACH ROW EXECUTE FUNCTION app.programs_assessor_guard();
CREATE TRIGGER programs_assessor_notify AFTER UPDATE OF assessor_user_id
  ON public.programs FOR EACH ROW EXECUTE FUNCTION app.programs_assessor_notify();
