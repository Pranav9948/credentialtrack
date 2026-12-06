ALTER TYPE "public"."requirement_kind" ADD VALUE 'pass_assessment';--> statement-breakpoint
ALTER TYPE "public"."requirement_kind" ADD VALUE 'minimum_programme_duration';--> statement-breakpoint
ALTER TYPE "public"."requirement_kind" ADD VALUE 'category_hours';--> statement-breakpoint
ALTER TABLE "credential_requirements" DROP CONSTRAINT "credential_requirements_shape";--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD COLUMN "hour_category" "hour_category";--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD COLUMN "assessment_id" uuid;--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD COLUMN "min_days" integer;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "certificate_title" text DEFAULT 'Certificate of Completion' NOT NULL;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "certificate_validity_months" smallint;--> statement-breakpoint
ALTER TABLE "assessments" ADD CONSTRAINT "assessments_program_id_key" UNIQUE("organization_id","program_id","id");--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_assessment_fk" FOREIGN KEY ("organization_id","program_id","assessment_id") REFERENCES "public"."assessments"("organization_id","program_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credential_requirements_assessment_idx" ON "credential_requirements" USING btree ("organization_id","program_id","assessment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credential_requirements_assessment_key" ON "credential_requirements" USING btree ("organization_id","program_id","assessment_id") WHERE "credential_requirements"."assessment_id" IS NOT NULL AND "credential_requirements"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "credential_requirements_min_days_key" ON "credential_requirements" USING btree ("organization_id","program_id") WHERE "credential_requirements"."min_days" IS NOT NULL AND "credential_requirements"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "credential_requirements_category_key" ON "credential_requirements" USING btree ("organization_id","program_id","hour_category") WHERE "credential_requirements"."hour_category" IS NOT NULL AND "credential_requirements"."status" = 'active';--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_shape" CHECK (("credential_requirements"."kind"::text = 'min_hours' AND "credential_requirements"."min_minutes" BETWEEN 1 AND 600000 AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."min_days" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'course' AND "credential_requirements"."course_id" IS NOT NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."min_minutes" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."min_days" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'module' AND "credential_requirements"."course_id" IS NOT NULL AND "credential_requirements"."module_id" IS NOT NULL AND "credential_requirements"."min_minutes" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."min_days" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'pass_assessment' AND "credential_requirements"."assessment_id" IS NOT NULL AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."min_minutes" IS NULL AND "credential_requirements"."min_days" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'minimum_programme_duration' AND "credential_requirements"."min_days" IS NOT NULL AND "credential_requirements"."min_days" BETWEEN 1 AND 3650 AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."min_minutes" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'category_hours' AND "credential_requirements"."hour_category" IS NOT NULL AND "credential_requirements"."min_minutes" IS NOT NULL AND "credential_requirements"."min_minutes" BETWEEN 1 AND 600000 AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."min_days" IS NULL));--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_certificate_title_valid" CHECK (char_length(btrim("programs"."certificate_title")) BETWEEN 1 AND 200 AND "programs"."certificate_title" = btrim("programs"."certificate_title") AND "programs"."certificate_title"::text !~ '[[:cntrl:]]');--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_certificate_validity_range" CHECK ("programs"."certificate_validity_months" IS NULL OR "programs"."certificate_validity_months" BETWEEN 1 AND 120);--> statement-breakpoint

-- Stage 11.4: new requirement kinds and program certificate settings - security and logic.
-- Design: docs/stage-11-design.md section 17 (decisions 3 and 7).
--
--   pass_assessment              met when THIS enrollment has at least one attempt of the
--                                assessment with status 'recorded' AND passed (PostgreSQL's
--                                generated column, Stage 11.3). Failed and voided never count.
--                                The assessment must be an ACTIVE assessment of the SAME
--                                program (composite foreign key + guard); one that an active
--                                requirement uses cannot be archived.
--   minimum_programme_duration   met when now() >= enrollments.created_at + min_days * 24 h
--                                (database clock, exact 24-hour days, no time zone involved).
--   category_hours               met when the APPROVED minutes of THIS enrollment in ONE hour
--                                category (hour_entries.category, 0019) reach min_minutes.
--                                Same rule as min_hours: only status 'approved' counts, so
--                                submitted, rejected, withdrawn and revoked (0022) never do.
--                                One active requirement per category and program.
--   certificate_title            per program, default 'Certificate of Completion', 1-200 chars.
--   certificate_validity_months  per program, 1-120 months; NULL = certificates never expire.
--
-- Same rules as the other requirements (0012): view programs:view, change programs:manage
-- (owner, admin, coordinator) through RLS; the guard re-checks every insert. Learners still
-- cannot read credential_requirements: they get their own requirements (and whether each
-- assessment requirement is met) from app.my_progress_requirements, replaced below.
--
-- The three new enum values were added in THIS transaction (migrations run in one), so every
-- statement below compares requirement kinds as text.
-- =====================================================================================

-- Managers change the new settings through the existing RLS update policies (0007 programs,
-- 0012 credential_requirements: owner, admin, coordinator of the current organization).
GRANT UPDATE (certificate_title, certificate_validity_months) ON public.programs TO credentialtrack_app;
GRANT UPDATE (min_days) ON public.credential_requirements TO credentialtrack_app;

SET ROLE credentialtrack_rls;

-- ----------------------------------------------------------------- assessment lock helper
-- Status of the assessment a new pass_assessment requirement points at, locked FOR SHARE so
-- archiving it waits for the insert. The requirements guard runs as the CALLER and the app role
-- cannot lock assessments itself (it has no UPDATE on them). Managers of the current
-- organization only; NULL when not allowed or not an assessment of that program.
CREATE FUNCTION app.lock_assessment_for_requirement(p_org_id uuid, p_program_id uuid,
                                                    p_assessment_id uuid)
  RETURNS public.program_status
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT a.status FROM public.assessments a
         WHERE p_org_id = app.current_org_id()
           AND app.has_org_role(p_org_id,
                 ARRAY['owner', 'admin', 'coordinator']::public.member_role[])
           AND a.organization_id = p_org_id AND a.program_id = p_program_id
           AND a.id = p_assessment_id
           FOR SHARE $$;

-- ------------------------------------------- assessments in use cannot be archived
-- app.assessments_guard as in 0027, plus: archiving an assessment that an ACTIVE requirement
-- uses is refused (remove the requirement first). Requirement inserts take FOR SHARE on the
-- assessment (helper above), so the two cannot race.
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
    -- Stage 11.4: a required assessment stays active while the requirement is active.
    IF NEW.status = 'archived' AND OLD.status = 'active'
       AND EXISTS (SELECT 1 FROM public.credential_requirements r
                    WHERE r.organization_id = OLD.organization_id
                      AND r.assessment_id = OLD.id AND r.status = 'active') THEN
      RAISE EXCEPTION 'This assessment is used by a credential requirement. Remove the requirement first'
        USING ERRCODE = '23514';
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

-- ------------------------------------------------------------- learner requirements
-- app.my_progress_requirements (0016) with the new kinds. The result type changes, so it is
-- dropped and created again (same name, arguments, owner, rules and grants). Learners still
-- cannot read credential_requirements, assessments or attempts directly. For a pass_assessment
-- requirement it returns the assessment's title and ONLY whether this enrollment has a
-- non-voided passing attempt - no scores, notes, reasons or user ids.
DROP FUNCTION app.my_progress_requirements(uuid, uuid);
CREATE FUNCTION app.my_progress_requirements(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (
    id uuid,
    kind public.requirement_kind,
    min_minutes integer,
    course_id uuid,
    course_name text,
    module_id uuid,
    module_name text,
    assessment_id uuid,
    assessment_title text,
    min_days integer,
    assessment_passed boolean,
    hour_category public.hour_category
  )
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT r.id, r.kind, r.min_minutes,
           r.course_id, c.name::text, r.module_id, m.name::text,
           r.assessment_id, a.title::text, r.min_days,
           CASE WHEN r.assessment_id IS NULL THEN NULL
                ELSE EXISTS (SELECT 1 FROM public.assessment_attempts t
                              WHERE t.organization_id = e.organization_id
                                AND t.enrollment_id = e.id
                                AND t.learner_user_id = e.user_id
                                AND t.assessment_id = r.assessment_id
                                AND t.status = 'recorded'
                                AND t.passed) END,
           r.hour_category
      FROM public.enrollments e
      JOIN public.cohorts co
        ON co.organization_id = e.organization_id AND co.id = e.cohort_id
      JOIN public.credential_requirements r
        ON r.organization_id = co.organization_id AND r.program_id = co.program_id
      LEFT JOIN public.courses c
        ON c.organization_id = r.organization_id AND c.id = r.course_id
      LEFT JOIN public.modules m
        ON m.organization_id = r.organization_id AND m.id = r.module_id
      LEFT JOIN public.assessments a
        ON a.organization_id = r.organization_id AND a.program_id = r.program_id
       AND a.id = r.assessment_id
     WHERE app.learner_can_view_hours(p_org_id, p_enrollment_id)
       AND e.organization_id = p_org_id
       AND e.id = p_enrollment_id
       AND r.status = 'active'
     ORDER BY CASE r.kind::text WHEN 'min_hours' THEN 0 WHEN 'category_hours' THEN 1
                                WHEN 'minimum_programme_duration' THEN 2 WHEN 'course' THEN 3
                                WHEN 'module' THEN 4 ELSE 5 END,
              r.hour_category, c.position, m.position, a.title, r.id $$;

REVOKE ALL ON FUNCTION app.my_progress_requirements(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.my_progress_requirements(uuid, uuid) TO credentialtrack_app;

-- ------------------------------------------------------------- live progress inputs
-- app.cohort_progress_inputs (0017) plus what the new kinds need: each requirement's assessment,
-- minimum days and hour category, each enrollment's date and approved minutes per category, the
-- database time of the snapshot, and which (enrollment, assessment) pairs have a non-voided
-- passing attempt. Still anonymous.
CREATE OR REPLACE FUNCTION app.cohort_progress_inputs(p_org_id uuid, p_cohort_id uuid) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT jsonb_build_object(
      'revision', coalesce((SELECT r.revision FROM public.cohort_progress_revisions r
                             WHERE r.organization_id = c.organization_id AND r.cohort_id = c.id), 0),
      'asOf', now(),
      'requirements', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', q.id, 'kind', q.kind, 'minMinutes', q.min_minutes,
                                            'courseId', q.course_id, 'moduleId', q.module_id,
                                            'assessmentId', q.assessment_id, 'minDays', q.min_days,
                                            'hourCategory', q.hour_category)
                         ORDER BY q.id)
          FROM public.credential_requirements q
         WHERE q.organization_id = c.organization_id AND q.program_id = c.program_id
           AND q.status = 'active'), '[]'::jsonb),
      'enrollments', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                 'id', e.id, 'status', e.status, 'enrolledAt', e.created_at,
                 'approvedMinutes', coalesce(h.approved, 0), 'pendingMinutes', coalesce(h.pending, 0),
                 'approvedByCategory', coalesce((
                   SELECT jsonb_object_agg(g.category, g.minutes)
                     FROM (SELECT x.category, sum(x.minutes) AS minutes
                             FROM public.hour_entries x
                            WHERE x.organization_id = e.organization_id AND x.enrollment_id = e.id
                              AND x.status = 'approved'
                            GROUP BY x.category) g), '{}'::jsonb))
               ORDER BY e.id)
          FROM public.enrollments e
          LEFT JOIN LATERAL (
            SELECT sum(x.minutes) FILTER (WHERE x.status = 'approved') AS approved,
                   sum(x.minutes) FILTER (WHERE x.status = 'submitted') AS pending
              FROM public.hour_entries x
             WHERE x.organization_id = e.organization_id AND x.enrollment_id = e.id) h ON true
         WHERE e.organization_id = c.organization_id AND e.cohort_id = c.id), '[]'::jsonb),
      'completions', coalesce((
        SELECT jsonb_agg(jsonb_build_object('enrollmentId', x.enrollment_id, 'kind', x.kind,
                                            'courseId', x.course_id, 'moduleId', x.module_id,
                                            'status', x.status)
                         ORDER BY x.enrollment_id, x.id)
          FROM public.completions x
          JOIN public.enrollments e ON e.organization_id = x.organization_id AND e.id = x.enrollment_id
         WHERE e.organization_id = c.organization_id AND e.cohort_id = c.id), '[]'::jsonb),
      'passedAssessments', coalesce((
        SELECT jsonb_agg(jsonb_build_object('enrollmentId', p.enrollment_id,
                                            'assessmentId', p.assessment_id)
                         ORDER BY p.enrollment_id, p.assessment_id)
          FROM (SELECT DISTINCT t.enrollment_id, t.assessment_id
                  FROM public.assessment_attempts t
                  JOIN public.enrollments e
                    ON e.organization_id = t.organization_id AND e.id = t.enrollment_id
                 WHERE e.organization_id = c.organization_id AND e.cohort_id = c.id
                   AND t.status = 'recorded' AND t.passed) p), '[]'::jsonb))
      FROM public.cohorts c
     WHERE c.organization_id = p_org_id AND c.id = p_cohort_id
       AND app.can_publish_cohort_progress(p_org_id, p_cohort_id) $$;

-- Recording or voiding an attempt changes progress: raise the cohort's revision (0017 pattern).
CREATE FUNCTION app.progress_bump_assessment_attempts() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  PERFORM app.bump_progress_revisions(array_agg(e.organization_id), array_agg(e.cohort_id))
     FROM changed n
     JOIN public.enrollments e ON e.organization_id = n.organization_id AND e.id = n.enrollment_id;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION app.lock_assessment_for_requirement(uuid, uuid, uuid),
  app.progress_bump_assessment_attempts() FROM PUBLIC;
-- The requirements guard runs as the caller (the app role) and needs the lock helper.
GRANT EXECUTE ON FUNCTION app.lock_assessment_for_requirement(uuid, uuid, uuid)
  TO credentialtrack_app;
GRANT EXECUTE ON FUNCTION app.progress_bump_assessment_attempts() TO credentialtrack_owner;

RESET ROLE;

-- ---------------------------------------------------------------- requirements guard
-- app.credential_requirements_guard as in 0012 (owned by the migration owner, runs as the
-- caller), plus: the assessment and the hour category never change, and a new pass_assessment
-- requirement needs an ACTIVE assessment of the same program (locked FOR SHARE through the helper).
CREATE OR REPLACE FUNCTION app.credential_requirements_guard() RETURNS trigger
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
       OR NEW.module_id IS DISTINCT FROM OLD.module_id
       OR NEW.assessment_id IS DISTINCT FROM OLD.assessment_id
       OR NEW.hour_category IS DISTINCT FROM OLD.hour_category THEN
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
  IF NEW.assessment_id IS NOT NULL THEN
    v_status := app.lock_assessment_for_requirement(NEW.organization_id, NEW.program_id,
                                                    NEW.assessment_id);
    IF v_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'Only active assessments of this program can be required'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------- triggers
CREATE TRIGGER progress_bump_insert AFTER INSERT ON public.assessment_attempts
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_assessment_attempts();
CREATE TRIGGER progress_bump_update AFTER UPDATE ON public.assessment_attempts
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_assessment_attempts();
