CREATE TYPE "public"."assessment_attempt_status" AS ENUM('recorded', 'voided');--> statement-breakpoint
CREATE TABLE "assessment_attempt_scores" (
	"organization_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"criterion_id" uuid NOT NULL,
	"points" integer NOT NULL,
	"max_points" integer NOT NULL,
	CONSTRAINT "assessment_attempt_scores_pkey" PRIMARY KEY("organization_id","assessment_id","attempt_id","criterion_id"),
	CONSTRAINT "assessment_attempt_scores_max_valid" CHECK ("assessment_attempt_scores"."max_points" BETWEEN 1 AND 1000),
	CONSTRAINT "assessment_attempt_scores_points_valid" CHECK ("assessment_attempt_scores"."points" BETWEEN 0 AND "assessment_attempt_scores"."max_points")
);
--> statement-breakpoint
CREATE TABLE "assessment_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"learner_user_id" uuid NOT NULL,
	"attempt_number" smallint NOT NULL,
	"total_points" integer NOT NULL,
	"possible_points" integer NOT NULL,
	"pass_mark" smallint NOT NULL,
	"score_percent" smallint GENERATED ALWAYS AS (((total_points * 100) / possible_points)::smallint) STORED,
	"passed" boolean GENERATED ALWAYS AS ((total_points * 100 >= pass_mark * possible_points)) STORED,
	"note" text,
	"status" "assessment_attempt_status" DEFAULT 'recorded' NOT NULL,
	"recorded_by_user_id" uuid,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_by_user_id" uuid,
	"voided_at" timestamp with time zone,
	"void_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_attempts_assessment_id_key" UNIQUE("organization_id","assessment_id","id"),
	CONSTRAINT "assessment_attempts_number_key" UNIQUE("organization_id","enrollment_id","assessment_id","attempt_number"),
	CONSTRAINT "assessment_attempts_number_valid" CHECK ("assessment_attempts"."attempt_number" >= 1),
	CONSTRAINT "assessment_attempts_points_valid" CHECK ("assessment_attempts"."possible_points" BETWEEN 1 AND 50000 AND "assessment_attempts"."total_points" BETWEEN 0 AND "assessment_attempts"."possible_points"),
	CONSTRAINT "assessment_attempts_pass_mark_range" CHECK ("assessment_attempts"."pass_mark" BETWEEN 1 AND 100),
	CONSTRAINT "assessment_attempts_note_length" CHECK ("assessment_attempts"."note" IS NULL OR char_length("assessment_attempts"."note") BETWEEN 1 AND 1000),
	CONSTRAINT "assessment_attempts_no_self" CHECK ("assessment_attempts"."recorded_by_user_id" IS DISTINCT FROM "assessment_attempts"."learner_user_id"),
	CONSTRAINT "assessment_attempts_void" CHECK (("assessment_attempts"."status" = 'recorded' AND "assessment_attempts"."voided_at" IS NULL AND "assessment_attempts"."voided_by_user_id" IS NULL
            AND "assessment_attempts"."void_reason" IS NULL)
       OR ("assessment_attempts"."status" = 'voided' AND "assessment_attempts"."voided_at" IS NOT NULL
            AND "assessment_attempts"."void_reason" ~ '[^[:space:]]' AND char_length("assessment_attempts"."void_reason") <= 1000))
);
--> statement-breakpoint
ALTER TABLE "assessment_attempt_scores" ADD CONSTRAINT "assessment_attempt_scores_attempt_fk" FOREIGN KEY ("organization_id","assessment_id","attempt_id") REFERENCES "public"."assessment_attempts"("organization_id","assessment_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_scores" ADD CONSTRAINT "assessment_attempt_scores_criterion_fk" FOREIGN KEY ("organization_id","assessment_id","criterion_id") REFERENCES "public"."assessment_criteria"("organization_id","assessment_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_recorded_by_user_id_users_id_fk" FOREIGN KEY ("recorded_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_voided_by_user_id_users_id_fk" FOREIGN KEY ("voided_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_enrollment_fk" FOREIGN KEY ("organization_id","enrollment_id","learner_user_id") REFERENCES "public"."enrollments"("organization_id","id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_assessment_fk" FOREIGN KEY ("organization_id","assessment_id") REFERENCES "public"."assessments"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assessment_attempt_scores_criterion_idx" ON "assessment_attempt_scores" USING btree ("organization_id","assessment_id","criterion_id");--> statement-breakpoint
CREATE INDEX "assessment_attempts_enrollment_idx" ON "assessment_attempts" USING btree ("organization_id","enrollment_id","learner_user_id");--> statement-breakpoint
-- =====================================================================================
-- Security for assessment attempts (Stage 11.3) - in the SAME migration as the tables.
-- Design: docs/stage-11-design.md (approved decisions 1-6).
--
--   record   owner, admin, coordinator: any active enrollment of the organization;
--            assessor: only enrollments of cohorts where they are an ACTIVE trainer;
--            never the learner themself - only through app.record_assessment_attempt
--   score    calculated by PostgreSQL (generated columns): score % = floor(total*100/possible),
--            passed = total*100 >= pass_mark*possible - the browser sends points only
--   limit    non-voided attempts < max_attempts; voided attempts do not count; attempt numbers
--            are unique per learner and assessment, so simultaneous recordings cannot both win
--   void     owner, admin, coordinator only, with a reason - only through
--            app.void_assessment_attempt; the attempt and its scores are kept as history
--   change   nothing else, ever (no UPDATE/DELETE for the app role; the guard refuses)
--   view     staff of the organization (RLS); a learner ONLY through
--            app.my_assessment_attempts (own visible enrollment; points per criterion,
--            no assessor note, no void reason)
--   freeze   criteria and pass mark cannot change once an assessment has any attempt
-- Lock order: enrollment (FOR SHARE) -> assessment (FOR SHARE) -> attempt rows.
-- Audit: assessment.attempt_recorded / assessment.attempt_voided (no notes, no reasons).
-- =====================================================================================

-- ----------------------------------------------------------------------- privileges
REVOKE ALL ON public.assessment_attempts, public.assessment_attempt_scores
  FROM PUBLIC, credentialtrack_app;
GRANT SELECT ON public.assessment_attempts, public.assessment_attempt_scores
  TO credentialtrack_app;

GRANT SELECT, INSERT ON public.assessment_attempts TO credentialtrack_rls;
GRANT UPDATE (status, void_reason, voided_at, voided_by_user_id)
  ON public.assessment_attempts TO credentialtrack_rls;
GRANT SELECT, INSERT ON public.assessment_attempt_scores TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.assessment_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_attempt_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_attempt_scores FORCE ROW LEVEL SECURITY;

-- Staff only. Learners have no policy: they read through app.my_assessment_attempts, which
-- leaves out the assessor's note and the void reason.
CREATE POLICY assessment_attempts_select ON public.assessment_attempts FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY assessment_attempt_scores_select ON public.assessment_attempt_scores FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY rls_helper_all ON public.assessment_attempts AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.assessment_attempt_scores AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------------- helpers
-- May the CALLING user record attempts for this enrollment? Managers: any enrollment of the
-- current organization; assessors: only as an ACTIVE trainer of its cohort. Same rule as
-- completions (0015) and hour reviews (0020), kept separate so it can evolve on its own.
CREATE FUNCTION app.can_record_assessment(p_org_id uuid, p_enrollment_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT p_org_id = app.current_org_id()
           AND EXISTS (SELECT 1 FROM public.enrollments e0
                        WHERE e0.organization_id = p_org_id AND e0.id = p_enrollment_id)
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

-- Does the assessment have any attempt (voided included)? Used by the freeze rules.
CREATE FUNCTION app.assessment_has_attempts(p_org_id uuid, p_assessment_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.assessment_attempts t
                        WHERE t.organization_id = p_org_id AND t.assessment_id = p_assessment_id) $$;

-- -------------------------------------------------------------------- guard triggers
CREATE FUNCTION app.assessment_attempts_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_status public.program_status;
  v_max integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'recorded' OR NEW.voided_at IS NOT NULL OR NEW.voided_by_user_id IS NOT NULL
       OR NEW.void_reason IS NOT NULL THEN
      RAISE EXCEPTION 'A new attempt must be recorded' USING ERRCODE = '23514';
    END IF;
    -- Who and when come from here, never from the statement.
    NEW.recorded_by_user_id := app.current_user_id();
    NEW.recorded_at := now();
    IF NEW.recorded_by_user_id IS NULL OR NEW.recorded_by_user_id = NEW.learner_user_id THEN
      RAISE EXCEPTION 'You cannot assess yourself' USING ERRCODE = '42501';
    END IF;
    IF NOT app.can_record_assessment(NEW.organization_id, NEW.enrollment_id) THEN
      RAISE EXCEPTION 'Only trainers of this cohort, coordinators, admins and owners can record attempts'
        USING ERRCODE = '42501';
    END IF;
    SELECT a.status, a.max_attempts INTO v_status, v_max FROM public.assessments a
     WHERE a.organization_id = NEW.organization_id AND a.id = NEW.assessment_id;
    IF v_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'Archived assessments cannot receive new attempts' USING ERRCODE = '23514';
    END IF;
    IF (SELECT count(*) FROM public.assessment_attempts t
         WHERE t.organization_id = NEW.organization_id AND t.enrollment_id = NEW.enrollment_id
           AND t.assessment_id = NEW.assessment_id AND t.status = 'recorded') >= v_max THEN
      RAISE EXCEPTION 'This learner has used all attempts for this assessment'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: the only change ever allowed is recorded -> voided, by a manager, with a reason.
  IF OLD.status = 'voided' THEN
    RAISE EXCEPTION 'This attempt has already been voided' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM 'voided'
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.assessment_id IS DISTINCT FROM OLD.assessment_id
     OR NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id
     OR NEW.learner_user_id IS DISTINCT FROM OLD.learner_user_id
     OR NEW.attempt_number IS DISTINCT FROM OLD.attempt_number
     OR NEW.total_points IS DISTINCT FROM OLD.total_points
     OR NEW.possible_points IS DISTINCT FROM OLD.possible_points
     OR NEW.pass_mark IS DISTINCT FROM OLD.pass_mark
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.recorded_by_user_id IS DISTINCT FROM OLD.recorded_by_user_id
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
    RAISE EXCEPTION 'Recorded attempts cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF app.current_user_id() IS NULL OR NOT app.has_org_role(OLD.organization_id,
       ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only coordinators, admins and owners can void attempts' USING ERRCODE = '42501';
  END IF;
  IF NEW.void_reason IS NULL OR NEW.void_reason !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'A reason is required to void an attempt' USING ERRCODE = '23514';
  END IF;
  NEW.voided_at := now();
  NEW.voided_by_user_id := app.current_user_id();
  RETURN NEW;
END $$;

-- Scores: written once (with their attempt), only for a recorded attempt, with the criterion's
-- real maximum. Never updated afterwards - voiding keeps the original points.
CREATE FUNCTION app.assessment_attempt_scores_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_max integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Recorded attempts cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.assessment_attempts t
                  WHERE t.organization_id = NEW.organization_id
                    AND t.assessment_id = NEW.assessment_id AND t.id = NEW.attempt_id
                    AND t.status = 'recorded') THEN
    RAISE EXCEPTION 'Recorded attempts cannot be changed' USING ERRCODE = '23514';
  END IF;
  SELECT c.max_points INTO v_max FROM public.assessment_criteria c
   WHERE c.organization_id = NEW.organization_id AND c.assessment_id = NEW.assessment_id
     AND c.id = NEW.criterion_id;
  IF v_max IS DISTINCT FROM NEW.max_points THEN
    RAISE EXCEPTION 'Points must be whole numbers from 0 to the criterion maximum'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- --------------------------------------------------------------- trusted functions
-- Record one attempt. p_scores: [{"criterionId": "...", "points": 8}, ...] - every criterion of
-- the assessment exactly once, whole points 0..max. PostgreSQL calculates totals, score and
-- pass/fail. Returns the attempt id, or NULL if the caller may not record for this enrollment /
-- the enrollment or assessment is not in the organization. Audit: assessment.attempt_recorded.
CREATE FUNCTION app.record_assessment_attempt(p_org_id uuid, p_enrollment_id uuid,
                                              p_assessment_id uuid, p_scores jsonb,
                                              p_note text)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_enr record;
  v_asm record;
  v_item jsonb;
  v_criteria integer;
  v_matched integer;
  v_distinct integer;
  v_within boolean;
  v_total integer;
  v_possible integer;
  v_used integer;
  v_last integer;
  v_id uuid;
  v_percent integer;
  v_passed boolean;
  v_note text := NULLIF(btrim(p_note), '');
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.can_record_assessment(p_org_id, p_enrollment_id) THEN
    RETURN NULL;
  END IF;
  -- 1. Enrollment first (FOR SHARE: withdrawing or completing it waits for us).
  SELECT e.user_id, e.status, k.program_id INTO v_enr
    FROM public.enrollments e
    JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
   WHERE e.organization_id = p_org_id AND e.id = p_enrollment_id
     FOR SHARE OF e;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_enr.user_id = app.current_user_id() THEN
    RAISE EXCEPTION 'You cannot assess yourself' USING ERRCODE = '42501';
  END IF;
  IF v_enr.status <> 'active' THEN
    RAISE EXCEPTION 'Attempts can only be recorded for active enrollments' USING ERRCODE = '23514';
  END IF;
  -- 2. Assessment (FOR SHARE: editing or archiving it waits for us).
  SELECT a.status, a.program_id, a.pass_mark, a.max_attempts INTO v_asm
    FROM public.assessments a
   WHERE a.organization_id = p_org_id AND a.id = p_assessment_id
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_asm.program_id <> v_enr.program_id THEN
    RAISE EXCEPTION 'This assessment is not part of the learner''s program' USING ERRCODE = '23514';
  END IF;
  IF v_asm.status <> 'active' THEN
    RAISE EXCEPTION 'Archived assessments cannot receive new attempts' USING ERRCODE = '23514';
  END IF;
  -- 3. Scores: shape first (nested checks - only cast what is known to be valid).
  IF p_scores IS NULL OR jsonb_typeof(p_scores) <> 'array' THEN
    RAISE EXCEPTION 'Score every criterion exactly once' USING ERRCODE = '23514';
  END IF;
  FOR v_item IN SELECT s FROM jsonb_array_elements(p_scores) s LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item->'criterionId') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'Score every criterion exactly once' USING ERRCODE = '23514';
    END IF;
    IF (v_item->>'criterionId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'Score every criterion exactly once' USING ERRCODE = '23514';
    END IF;
    IF jsonb_typeof(v_item->'points') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Points must be whole numbers from 0 to the criterion maximum'
        USING ERRCODE = '23514';
    END IF;
    IF (v_item->>'points')::numeric <> trunc((v_item->>'points')::numeric)
       OR (v_item->>'points')::numeric < 0 OR (v_item->>'points')::numeric > 1000 THEN
      RAISE EXCEPTION 'Points must be whole numbers from 0 to the criterion maximum'
        USING ERRCODE = '23514';
    END IF;
  END LOOP;
  -- ... then: every criterion of THIS assessment exactly once, points within its maximum.
  SELECT count(*) INTO v_criteria FROM public.assessment_criteria c
   WHERE c.organization_id = p_org_id AND c.assessment_id = p_assessment_id;
  SELECT count(*), count(DISTINCT c.id),
         bool_and((s->>'points')::integer <= c.max_points),
         COALESCE(sum((s->>'points')::integer), 0), COALESCE(sum(c.max_points), 0)
    INTO v_matched, v_distinct, v_within, v_total, v_possible
    FROM jsonb_array_elements(p_scores) s
    JOIN public.assessment_criteria c
      ON c.organization_id = p_org_id AND c.assessment_id = p_assessment_id
     AND c.id = (s->>'criterionId')::uuid;
  IF jsonb_array_length(p_scores) <> v_criteria OR v_matched <> v_criteria
     OR v_distinct <> v_criteria OR v_criteria = 0 THEN
    RAISE EXCEPTION 'Score every criterion exactly once' USING ERRCODE = '23514';
  END IF;
  IF NOT v_within THEN
    RAISE EXCEPTION 'Points must be whole numbers from 0 to the criterion maximum'
      USING ERRCODE = '23514';
  END IF;
  -- 4. Attempt limit (voided attempts do not count) and the next number (voided ones do).
  SELECT count(*) FILTER (WHERE t.status = 'recorded'), COALESCE(max(t.attempt_number), 0)
    INTO v_used, v_last
    FROM public.assessment_attempts t
   WHERE t.organization_id = p_org_id AND t.enrollment_id = p_enrollment_id
     AND t.assessment_id = p_assessment_id;
  IF v_used >= v_asm.max_attempts THEN
    RAISE EXCEPTION 'This learner has used all attempts for this assessment' USING ERRCODE = '23514';
  END IF;
  -- 5. Write. A simultaneous recording computed the same number: the unique key lets only one
  --    of the two succeed (the other gets assessment_attempts_number_key).
  INSERT INTO public.assessment_attempts (organization_id, assessment_id, enrollment_id,
                                          learner_user_id, attempt_number, total_points,
                                          possible_points, pass_mark, note)
  VALUES (p_org_id, p_assessment_id, p_enrollment_id, v_enr.user_id, v_last + 1, v_total,
          v_possible, v_asm.pass_mark, v_note)
  RETURNING id, score_percent, passed INTO v_id, v_percent, v_passed;
  INSERT INTO public.assessment_attempt_scores (organization_id, assessment_id, attempt_id,
                                                criterion_id, points, max_points)
  SELECT p_org_id, p_assessment_id, v_id, c.id, (s->>'points')::integer, c.max_points
    FROM jsonb_array_elements(p_scores) s
    JOIN public.assessment_criteria c
      ON c.organization_id = p_org_id AND c.assessment_id = p_assessment_id
     AND c.id = (s->>'criterionId')::uuid;
  -- Never the note (free text).
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'assessment.attempt_recorded', 'assessment_attempt',
          v_id::text,
          jsonb_build_object('attemptId', v_id, 'assessmentId', p_assessment_id,
                             'enrollmentId', p_enrollment_id, 'learnerUserId', v_enr.user_id,
                             'attemptNumber', v_last + 1, 'totalPoints', v_total,
                             'possiblePoints', v_possible, 'scorePercent', v_percent,
                             'passed', v_passed));
  RETURN v_id;
END $$;

-- Void an attempt recorded in error (owner/admin/coordinator, reason required). It stays as
-- history and stops counting. Returns the id, or NULL if the caller may not / not found.
-- Audit: assessment.attempt_voided (without the reason).
CREATE FUNCTION app.void_assessment_attempt(p_org_id uuid, p_attempt_id uuid, p_reason text)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_old record;
  v_reason text := NULLIF(regexp_replace(p_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_old FROM public.assessment_attempts t
   WHERE t.organization_id = p_org_id AND t.id = p_attempt_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_old.status <> 'recorded' THEN
    RAISE EXCEPTION 'This attempt has already been voided' USING ERRCODE = '23514';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A reason is required to void an attempt' USING ERRCODE = '23514';
  END IF;
  UPDATE public.assessment_attempts t SET status = 'voided', void_reason = v_reason
   WHERE t.organization_id = p_org_id AND t.id = p_attempt_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'assessment.attempt_voided', 'assessment_attempt',
          p_attempt_id::text,
          jsonb_build_object('attemptId', p_attempt_id, 'assessmentId', v_old.assessment_id,
                             'enrollmentId', v_old.enrollment_id,
                             'learnerUserId', v_old.learner_user_id,
                             'attemptNumber', v_old.attempt_number));
  RETURN p_attempt_id;
END $$;

-- The CALLING learner's attempts for one of their own enrollments (while
-- app.learner_can_view_hours allows): numbers, points per criterion, score, pass/fail, voided
-- or not - NOT the assessor's note, the void reason or who recorded/voided.
CREATE FUNCTION app.my_assessment_attempts(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (attempt_id uuid, assessment_id uuid, assessment_title text,
                 attempt_number integer, status text, total_points integer,
                 possible_points integer, pass_mark integer, score_percent integer,
                 passed boolean, recorded_at timestamptz, voided_at timestamptz, scores jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT t.id, t.assessment_id, a.title::text, t.attempt_number::integer, t.status::text,
               t.total_points, t.possible_points, t.pass_mark::integer,
               t.score_percent::integer, t.passed, t.recorded_at, t.voided_at,
               (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', c.name::text,
                                                             'points', s.points,
                                                             'maxPoints', s.max_points)
                                          ORDER BY c.position), '[]'::jsonb)
                  FROM public.assessment_attempt_scores s
                  JOIN public.assessment_criteria c
                    ON c.organization_id = s.organization_id
                   AND c.assessment_id = s.assessment_id AND c.id = s.criterion_id
                 WHERE s.organization_id = t.organization_id
                   AND s.assessment_id = t.assessment_id AND s.attempt_id = t.id)
          FROM public.assessment_attempts t
          JOIN public.assessments a ON a.organization_id = t.organization_id
                                   AND a.id = t.assessment_id
         WHERE p_org_id = app.current_org_id()
           AND t.organization_id = p_org_id
           AND t.enrollment_id = p_enrollment_id
           AND t.learner_user_id = app.current_user_id()
           AND app.learner_can_view_hours(p_org_id, p_enrollment_id)
         ORDER BY a.title, t.assessment_id, t.attempt_number $$;

-- app.assessments_guard, as in 0026, plus: the pass mark is frozen once an attempt exists.
CREATE OR REPLACE FUNCTION app.assessments_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_program_status public.program_status;
  v_course_status public.program_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'A new assessment must be active' USING ERRCODE = '23514';
    END IF;
    NEW.created_by_user_id := app.current_user_id();
  ELSE
    IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
       OR NEW.program_id IS DISTINCT FROM OLD.program_id
       OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'An assessment cannot be moved to another program' USING ERRCODE = '42501';
    END IF;
    -- Stage 11.3: the pass mark is frozen once any attempt exists (results must keep meaning).
    IF NEW.pass_mark IS DISTINCT FROM OLD.pass_mark
       AND app.assessment_has_attempts(OLD.organization_id, OLD.id) THEN
      RAISE EXCEPTION 'The pass mark cannot change after the first attempt' USING ERRCODE = '23514';
    END IF;
  END IF;
  -- New or reactivated: the program must be active.
  IF NEW.status = 'active' AND (TG_OP = 'INSERT' OR OLD.status = 'archived') THEN
    SELECT p.status INTO v_program_status FROM public.programs p
     WHERE p.organization_id = NEW.organization_id AND p.id = NEW.program_id;
    IF v_program_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'Archived programs cannot receive new or reactivated assessments'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  -- A newly linked course must be active (the foreign key already ties it to the program).
  IF NEW.course_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.course_id IS DISTINCT FROM OLD.course_id) THEN
    SELECT c.status INTO v_course_status FROM public.courses c
     WHERE c.organization_id = NEW.organization_id AND c.program_id = NEW.program_id
       AND c.id = NEW.course_id;
    IF v_course_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'The course must be an active course of this program'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- app.assessment_criteria_guard, as in 0026, plus: criteria frozen once an attempt exists.
CREATE OR REPLACE FUNCTION app.assessment_criteria_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_row record;
  v_status public.program_status;
  v_count integer;
BEGIN
  v_row := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF TG_OP = 'UPDATE' AND (NEW.organization_id IS DISTINCT FROM OLD.organization_id
                           OR NEW.assessment_id IS DISTINCT FROM OLD.assessment_id) THEN
    RAISE EXCEPTION 'A criterion cannot be moved to another assessment' USING ERRCODE = '42501';
  END IF;
  SELECT a.status INTO v_status FROM public.assessments a
   WHERE a.organization_id = v_row.organization_id AND a.id = v_row.assessment_id;
  -- (Deleting the assessment itself cascades; there is no row then - allowed.)
  IF FOUND AND v_status <> 'active' THEN
    RAISE EXCEPTION 'Archived assessments cannot be changed' USING ERRCODE = '23514';
  END IF;
  -- Stage 11.3: criteria are frozen once any attempt exists.
  IF FOUND AND app.assessment_has_attempts(v_row.organization_id, v_row.assessment_id) THEN
    RAISE EXCEPTION 'Criteria cannot change after the first attempt' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT count(*) INTO v_count FROM public.assessment_criteria c
     WHERE c.organization_id = NEW.organization_id AND c.assessment_id = NEW.assessment_id;
    IF v_count >= 50 THEN
      RAISE EXCEPTION 'An assessment can have at most 50 criteria' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;

-- app.assessment_update, as in 0026, plus the pass-mark freeze (clear message).
CREATE OR REPLACE FUNCTION app.assessment_update(p_org_id uuid, p_assessment_id uuid, p_course_id uuid,
                                      p_title text, p_description text, p_pass_mark integer,
                                      p_max_attempts integer)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_old record;
  v_fields text[] := ARRAY[]::text[];
  v_title text := btrim(p_title);
  v_description text := NULLIF(btrim(p_description), '');
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_old FROM public.assessments a
   WHERE a.organization_id = p_org_id AND a.id = p_assessment_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_old.status <> 'active' THEN
    RAISE EXCEPTION 'Archived assessments cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF p_pass_mark IS NULL OR p_pass_mark NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'The pass mark must be a whole number from 1 to 100' USING ERRCODE = '23514';
  END IF;
  IF p_max_attempts IS NULL OR p_max_attempts NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'Maximum attempts must be a whole number from 1 to 10' USING ERRCODE = '23514';
  END IF;
  -- Stage 11.3: clear message before the guard refuses it too.
  IF p_pass_mark IS DISTINCT FROM v_old.pass_mark::integer
     AND app.assessment_has_attempts(p_org_id, p_assessment_id) THEN
    RAISE EXCEPTION 'The pass mark cannot change after the first attempt' USING ERRCODE = '23514';
  END IF;
  IF v_title IS DISTINCT FROM v_old.title::text THEN
    v_fields := array_append(v_fields, 'title');
  END IF;
  IF v_description IS DISTINCT FROM v_old.description THEN
    v_fields := array_append(v_fields, 'description');
  END IF;
  IF p_course_id IS DISTINCT FROM v_old.course_id THEN
    v_fields := array_append(v_fields, 'courseId');
  END IF;
  IF p_pass_mark IS DISTINCT FROM v_old.pass_mark::integer THEN
    v_fields := array_append(v_fields, 'passMark');
  END IF;
  IF p_max_attempts IS DISTINCT FROM v_old.max_attempts::integer THEN
    v_fields := array_append(v_fields, 'maxAttempts');
  END IF;
  IF cardinality(v_fields) = 0 THEN
    RETURN p_assessment_id; -- nothing to change, nothing to audit
  END IF;
  UPDATE public.assessments a
     SET title = v_title, description = v_description, course_id = p_course_id,
         pass_mark = p_pass_mark, max_attempts = p_max_attempts
   WHERE a.organization_id = p_org_id AND a.id = p_assessment_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'assessment.updated', 'assessment', p_assessment_id::text,
          jsonb_build_object('assessmentId', p_assessment_id, 'fields', to_jsonb(v_fields),
                             'passMark', p_pass_mark, 'maxAttempts', p_max_attempts));
  RETURN p_assessment_id;
END $$;

-- app.assessment_replace_criteria, as in 0026, plus the criteria freeze (clear message).
CREATE OR REPLACE FUNCTION app.assessment_replace_criteria(p_org_id uuid, p_assessment_id uuid,
                                                p_criteria jsonb)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_status public.program_status;
  v_counts record;
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RETURN NULL;
  END IF;
  SELECT a.status INTO v_status FROM public.assessments a
   WHERE a.organization_id = p_org_id AND a.id = p_assessment_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_status <> 'active' THEN
    RAISE EXCEPTION 'Archived assessments cannot be changed' USING ERRCODE = '23514';
  END IF;
  -- Stage 11.3: clear message before the guard refuses it too.
  IF app.assessment_has_attempts(p_org_id, p_assessment_id) THEN
    RAISE EXCEPTION 'Criteria cannot change after the first attempt' USING ERRCODE = '23514';
  END IF;
  DELETE FROM public.assessment_criteria c
   WHERE c.organization_id = p_org_id AND c.assessment_id = p_assessment_id;
  SELECT * INTO v_counts FROM app.assessment_insert_criteria(p_org_id, p_assessment_id, p_criteria);
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'assessment.criteria_changed', 'assessment',
          p_assessment_id::text,
          jsonb_build_object('assessmentId', p_assessment_id,
                             'criteriaCount', v_counts.criteria_count,
                             'possiblePoints', v_counts.possible_points));
  RETURN p_assessment_id;
END $$;
REVOKE ALL ON FUNCTION app.can_record_assessment(uuid, uuid),
  app.assessment_has_attempts(uuid, uuid),
  app.assessment_attempts_guard(), app.assessment_attempt_scores_guard(),
  app.record_assessment_attempt(uuid, uuid, uuid, jsonb, text),
  app.void_assessment_attempt(uuid, uuid, text),
  app.my_assessment_attempts(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_record_assessment(uuid, uuid),
  app.record_assessment_attempt(uuid, uuid, uuid, jsonb, text),
  app.void_assessment_attempt(uuid, uuid, text),
  app.my_assessment_attempts(uuid, uuid) TO credentialtrack_app;
-- The owner role attaches the triggers below.
GRANT EXECUTE ON FUNCTION app.assessment_attempts_guard(), app.assessment_attempt_scores_guard()
  TO credentialtrack_owner;

RESET ROLE;

-- ------------------------------------------------------------------------- triggers
CREATE TRIGGER assessment_attempts_timestamps BEFORE INSERT OR UPDATE ON public.assessment_attempts
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER assessment_attempts_guard BEFORE INSERT OR UPDATE ON public.assessment_attempts
  FOR EACH ROW EXECUTE FUNCTION app.assessment_attempts_guard();
CREATE TRIGGER assessment_attempt_scores_guard BEFORE INSERT OR UPDATE ON public.assessment_attempt_scores
  FOR EACH ROW EXECUTE FUNCTION app.assessment_attempt_scores_guard();
