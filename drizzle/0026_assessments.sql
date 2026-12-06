CREATE TABLE "assessment_criteria" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"name" "citext" NOT NULL,
	"max_points" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_criteria_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "assessment_criteria_assessment_id_key" UNIQUE("organization_id","assessment_id","id"),
	CONSTRAINT "assessment_criteria_name_valid" CHECK (char_length(btrim("assessment_criteria"."name"::text)) BETWEEN 1 AND 200 AND "assessment_criteria"."name"::text !~ '[[:cntrl:]]'),
	CONSTRAINT "assessment_criteria_position_range" CHECK ("assessment_criteria"."position" BETWEEN 1 AND 50),
	CONSTRAINT "assessment_criteria_max_points_range" CHECK ("assessment_criteria"."max_points" BETWEEN 1 AND 1000)
);
--> statement-breakpoint
CREATE TABLE "assessments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"program_id" uuid NOT NULL,
	"course_id" uuid,
	"title" "citext" NOT NULL,
	"description" text,
	"pass_mark" smallint NOT NULL,
	"max_attempts" smallint NOT NULL,
	"status" "program_status" DEFAULT 'active' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessments_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "assessments_title_valid" CHECK (char_length(btrim("assessments"."title"::text)) BETWEEN 1 AND 200 AND "assessments"."title"::text !~ '[[:cntrl:]]'),
	CONSTRAINT "assessments_description_length" CHECK ("assessments"."description" IS NULL OR char_length("assessments"."description") <= 2000),
	CONSTRAINT "assessments_pass_mark_range" CHECK ("assessments"."pass_mark" BETWEEN 1 AND 100),
	CONSTRAINT "assessments_max_attempts_range" CHECK ("assessments"."max_attempts" BETWEEN 1 AND 10)
);
--> statement-breakpoint
ALTER TABLE "assessment_criteria" ADD CONSTRAINT "assessment_criteria_assessment_fk" FOREIGN KEY ("organization_id","assessment_id") REFERENCES "public"."assessments"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessments" ADD CONSTRAINT "assessments_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessments" ADD CONSTRAINT "assessments_program_fk" FOREIGN KEY ("organization_id","program_id") REFERENCES "public"."programs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessments" ADD CONSTRAINT "assessments_course_fk" FOREIGN KEY ("organization_id","program_id","course_id") REFERENCES "public"."courses"("organization_id","program_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_criteria_position_key" ON "assessment_criteria" USING btree ("organization_id","assessment_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_criteria_name_key" ON "assessment_criteria" USING btree ("organization_id","assessment_id","name");--> statement-breakpoint
CREATE INDEX "assessments_program_course_idx" ON "assessments" USING btree ("organization_id","program_id","course_id");--> statement-breakpoint
CREATE UNIQUE INDEX "assessments_program_title_key" ON "assessments" USING btree ("organization_id","program_id","title") WHERE "assessments"."status" = 'active';--> statement-breakpoint
-- =====================================================================================
-- Security for assessments (Stage 11.2) - in the SAME migration as the tables (the bootstrap
-- default privileges would otherwise leave them briefly open; see 0007).
--
-- Rules (approved design: docs/stage-11-design.md; must match src/server/authz/permissions.ts):
--   view              owner, admin, coordinator, assessor (programs:view) - RLS below
--                     learners: only through app.my_assessments (their own visible enrollment)
--   create / edit /   owner, admin, coordinator (programs:manage) - ONLY through the trusted
--   criteria / status functions below; the app role has no INSERT/UPDATE/DELETE at all
--   delete            nobody: archiving keeps history (criteria may be replaced before attempts)
-- Every change writes its audit event in the same transaction (no titles, names or notes in
-- the details). Always only inside the organization in app.org_id, with an active membership
-- in an active organization (app.has_org_role). No Platform Admin exception.
--
-- Integrity: same organization everywhere (two-column foreign keys); a linked course belongs
-- to the same program (assessments_course_fk) and must be active; new assessments need an
-- active program; at most 50 criteria; names unique per assessment, titles unique among the
-- program's active assessments (citext: ignoring case).
-- Stage 11.3 (0027) adds: criteria and pass mark frozen once an attempt exists.
-- =====================================================================================

-- ----------------------------------------------------------------------- privileges
REVOKE ALL ON public.assessments, public.assessment_criteria FROM PUBLIC, credentialtrack_app;
GRANT SELECT ON public.assessments, public.assessment_criteria TO credentialtrack_app;

-- Helper role (owns the trusted functions): exactly what they need.
GRANT SELECT, INSERT ON public.assessments TO credentialtrack_rls;
GRANT UPDATE (title, description, course_id, pass_mark, max_attempts, status)
  ON public.assessments TO credentialtrack_rls;
GRANT SELECT, INSERT, DELETE ON public.assessment_criteria TO credentialtrack_rls;
GRANT SELECT ON public.programs, public.courses, public.cohorts, public.enrollments
  TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessments FORCE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_criteria ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_criteria FORCE ROW LEVEL SECURITY;

CREATE POLICY assessments_select ON public.assessments FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
CREATE POLICY assessment_criteria_select ON public.assessment_criteria FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
-- RLS helper role (0014): same access pattern as every other RLS table.
CREATE POLICY rls_helper_all ON public.assessments AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.assessment_criteria AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- -------------------------------------------------------------------- guard triggers
-- Second wall behind the functions: whatever writes, these rules hold.
CREATE FUNCTION app.assessments_guard() RETURNS trigger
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

CREATE FUNCTION app.assessment_criteria_guard() RETURNS trigger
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

-- --------------------------------------------------------------- trusted functions
-- Internal: validate and insert the criteria list of an assessment (replacing nothing).
-- p_criteria: [{"name": "Hand preparation", "maxPoints": 10}, ...] - 1 to 50 entries, names
-- non-blank, different (ignoring case), max points whole numbers 1-1000. Returns
-- (criteria count, total possible points). Not callable by the app role.
CREATE FUNCTION app.assessment_insert_criteria(p_org_id uuid, p_assessment_id uuid,
                                              p_criteria jsonb,
                                              OUT criteria_count integer,
                                              OUT possible_points integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_item jsonb;
  v_pos integer := 0;
  v_name text;
  v_points numeric;
BEGIN
  IF p_criteria IS NULL OR jsonb_typeof(p_criteria) <> 'array'
     OR jsonb_array_length(p_criteria) NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'An assessment needs 1 to 50 criteria' USING ERRCODE = '23514';
  END IF;
  -- 1. Every item is valid (before anything is written).
  FOR v_item IN SELECT e FROM jsonb_array_elements(p_criteria) e LOOP
    v_name := CASE WHEN jsonb_typeof(v_item) = 'object' THEN btrim(v_item->>'name') END;
    IF v_name IS NULL OR v_name = '' OR char_length(v_name) > 200 THEN
      RAISE EXCEPTION 'Each criterion needs a name of 1 to 200 characters' USING ERRCODE = '23514';
    END IF;
    -- Nested checks: only cast once it is known to be a JSON number.
    IF jsonb_typeof(v_item->'maxPoints') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Maximum points must be a whole number from 1 to 1000'
        USING ERRCODE = '23514';
    END IF;
    v_points := (v_item->>'maxPoints')::numeric;
    IF v_points <> trunc(v_points) OR v_points NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION 'Maximum points must be a whole number from 1 to 1000'
        USING ERRCODE = '23514';
    END IF;
  END LOOP;
  -- 2. Names are different, ignoring case and surrounding spaces.
  IF (SELECT count(DISTINCT lower(btrim(e->>'name'))) FROM jsonb_array_elements(p_criteria) e)
     <> jsonb_array_length(p_criteria) THEN
    RAISE EXCEPTION 'Each criterion needs a different name' USING ERRCODE = '23514';
  END IF;
  -- 3. Insert in the given order (positions 1..n).
  possible_points := 0;
  FOR v_item IN SELECT e FROM jsonb_array_elements(p_criteria) e LOOP
    v_pos := v_pos + 1;
    v_points := (v_item->>'maxPoints')::numeric;
    INSERT INTO public.assessment_criteria (organization_id, assessment_id, position, name, max_points)
    VALUES (p_org_id, p_assessment_id, v_pos, btrim(v_item->>'name'), v_points::integer);
    possible_points := possible_points + v_points::integer;
  END LOOP;
  criteria_count := v_pos;
END $$;

-- Owner/admin/coordinator create an assessment with its criteria. Returns the new id, or NULL
-- if the caller may not / the program is not in the organization. Audit: assessment.created.
CREATE FUNCTION app.assessment_create(p_org_id uuid, p_program_id uuid, p_course_id uuid,
                                      p_title text, p_description text, p_pass_mark integer,
                                      p_max_attempts integer, p_criteria jsonb)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_id uuid;
  v_counts record;
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RETURN NULL;
  END IF;
  -- Unknown or another organization's program: NULL. (Whether it is active is checked by the
  -- guard on insert; the helper role only READS programs, so there is no row lock here.)
  PERFORM 1 FROM public.programs p WHERE p.organization_id = p_org_id AND p.id = p_program_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF p_pass_mark IS NULL OR p_pass_mark NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'The pass mark must be a whole number from 1 to 100' USING ERRCODE = '23514';
  END IF;
  IF p_max_attempts IS NULL OR p_max_attempts NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'Maximum attempts must be a whole number from 1 to 10' USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.assessments (organization_id, program_id, course_id, title, description,
                                  pass_mark, max_attempts)
  VALUES (p_org_id, p_program_id, p_course_id, btrim(p_title), NULLIF(btrim(p_description), ''),
          p_pass_mark, p_max_attempts)
  RETURNING id INTO v_id;
  SELECT * INTO v_counts FROM app.assessment_insert_criteria(p_org_id, v_id, p_criteria);
  -- Never the title or criterion names (free text).
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'assessment.created', 'assessment', v_id::text,
          jsonb_build_object('assessmentId', v_id, 'programId', p_program_id,
                             'courseId', p_course_id, 'passMark', p_pass_mark,
                             'maxAttempts', p_max_attempts,
                             'criteriaCount', v_counts.criteria_count,
                             'possiblePoints', v_counts.possible_points));
  RETURN v_id;
END $$;

-- Owner/admin/coordinator change title, description, course link, pass mark, max attempts of
-- an ACTIVE assessment (all values given; the service merges partial edits). Returns the id,
-- or NULL if the caller may not / not found. Audit: assessment.updated (changed field names).
CREATE FUNCTION app.assessment_update(p_org_id uuid, p_assessment_id uuid, p_course_id uuid,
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

-- Owner/admin/coordinator replace ALL criteria of an ACTIVE assessment (Stage 11.3 adds: only
-- while no attempt exists). Returns the id, or NULL if the caller may not / not found.
-- Audit: assessment.criteria_changed.
CREATE FUNCTION app.assessment_replace_criteria(p_org_id uuid, p_assessment_id uuid,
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

-- Owner/admin/coordinator archive or reactivate. Returns the id, or NULL if the caller may not
-- / not found. Audit: assessment.archived / assessment.reactivated (nothing if unchanged).
CREATE FUNCTION app.assessment_set_status(p_org_id uuid, p_assessment_id uuid,
                                          p_status public.program_status)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_old public.program_status;
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RETURN NULL;
  END IF;
  IF p_status IS NULL THEN
    RAISE EXCEPTION 'Choose active or archived' USING ERRCODE = '23514';
  END IF;
  SELECT a.status INTO v_old FROM public.assessments a
   WHERE a.organization_id = p_org_id AND a.id = p_assessment_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_old = p_status THEN
    RETURN p_assessment_id;
  END IF;
  UPDATE public.assessments a SET status = p_status
   WHERE a.organization_id = p_org_id AND a.id = p_assessment_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(),
          CASE WHEN p_status = 'archived' THEN 'assessment.archived' ELSE 'assessment.reactivated' END,
          'assessment', p_assessment_id::text,
          jsonb_build_object('assessmentId', p_assessment_id));
  RETURN p_assessment_id;
END $$;

-- The CALLING learner's view: active assessments of their own enrollment's program, while
-- app.learner_can_view_hours allows (same rule as their hours). Titles, pass mark, attempts
-- allowed, total possible points and criteria (name, max points, in order) - no staff data.
CREATE FUNCTION app.my_assessments(p_org_id uuid, p_enrollment_id uuid)
  RETURNS TABLE (assessment_id uuid, title text, description text, course_name text,
                 pass_mark integer, max_attempts integer, possible_points integer, criteria jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT a.id, a.title::text, a.description, c.name::text,
               a.pass_mark::integer, a.max_attempts::integer,
               (SELECT COALESCE(sum(cr.max_points), 0)::integer FROM public.assessment_criteria cr
                 WHERE cr.organization_id = a.organization_id AND cr.assessment_id = a.id),
               (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', cr.name::text,
                                                             'maxPoints', cr.max_points)
                                          ORDER BY cr.position), '[]'::jsonb)
                  FROM public.assessment_criteria cr
                 WHERE cr.organization_id = a.organization_id AND cr.assessment_id = a.id)
          FROM public.enrollments e
          JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
          JOIN public.assessments a ON a.organization_id = k.organization_id
                                   AND a.program_id = k.program_id
          LEFT JOIN public.courses c ON c.organization_id = a.organization_id
                                    AND c.program_id = a.program_id AND c.id = a.course_id
         WHERE p_org_id = app.current_org_id()
           AND e.organization_id = p_org_id
           AND e.id = p_enrollment_id
           AND app.learner_can_view_hours(p_org_id, p_enrollment_id)
           AND a.status = 'active'
         ORDER BY a.title, a.id $$;

REVOKE ALL ON FUNCTION app.assessments_guard(), app.assessment_criteria_guard(),
  app.assessment_insert_criteria(uuid, uuid, jsonb),
  app.assessment_create(uuid, uuid, uuid, text, text, integer, integer, jsonb),
  app.assessment_update(uuid, uuid, uuid, text, text, integer, integer),
  app.assessment_replace_criteria(uuid, uuid, jsonb),
  app.assessment_set_status(uuid, uuid, public.program_status),
  app.my_assessments(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.assessment_create(uuid, uuid, uuid, text, text, integer, integer, jsonb),
  app.assessment_update(uuid, uuid, uuid, text, text, integer, integer),
  app.assessment_replace_criteria(uuid, uuid, jsonb),
  app.assessment_set_status(uuid, uuid, public.program_status),
  app.my_assessments(uuid, uuid) TO credentialtrack_app;
-- The owner role attaches the triggers below.
GRANT EXECUTE ON FUNCTION app.assessments_guard(), app.assessment_criteria_guard()
  TO credentialtrack_owner;

RESET ROLE;

-- ------------------------------------------------------------------------- triggers
CREATE TRIGGER assessments_timestamps BEFORE INSERT OR UPDATE ON public.assessments
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER assessment_criteria_timestamps BEFORE INSERT OR UPDATE ON public.assessment_criteria
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER assessments_guard BEFORE INSERT OR UPDATE ON public.assessments
  FOR EACH ROW EXECUTE FUNCTION app.assessments_guard();
CREATE TRIGGER assessment_criteria_guard BEFORE INSERT OR UPDATE OR DELETE ON public.assessment_criteria
  FOR EACH ROW EXECUTE FUNCTION app.assessment_criteria_guard();
