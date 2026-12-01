CREATE TABLE "cohort_progress_revisions" (
	"organization_id" uuid NOT NULL,
	"cohort_id" uuid NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"published_revision" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cohort_progress_revisions_pkey" PRIMARY KEY("organization_id","cohort_id"),
	CONSTRAINT "cohort_progress_revisions_order" CHECK ("cohort_progress_revisions"."revision" >= 0 AND "cohort_progress_revisions"."published_revision" BETWEEN 0 AND "cohort_progress_revisions"."revision")
);
--> statement-breakpoint
ALTER TABLE "cohort_progress_revisions" ADD CONSTRAINT "cohort_progress_revisions_cohort_fk" FOREIGN KEY ("organization_id","cohort_id") REFERENCES "public"."cohorts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- =====================================================================================
-- Progress revisions and the progress publisher's trusted reads (Stage 8.7)
--
-- 1. A counter per cohort, raised by STATEMENT-level triggers in the SAME transaction as every
--    progress-related change (hour entries, enrollments, completions, cohorts, requirements),
--    whatever made it: a Server Action, an API route, or the database itself (e.g. member
--    removal withdrawing enrollments). It only ever increases and becomes visible exactly when
--    the change commits; updates of one cohort's row are serialized by its row lock. A
--    statement raises each affected cohort ONCE, in cohort-id order (no deadlocks between
--    statements touching several cohorts). The row lock is taken LAST in every transaction.
-- 2. Trusted functions for the publisher ONLY (src/server/realtime/publisher.ts):
--      app.cohort_progress_inputs   anonymous inputs of one cohort + its revision (no names,
--                                   e-mails, notes or user ids), in ONE statement snapshot
--      app.pending_progress_cohorts cohorts with revision > published_revision
--      app.mark_progress_published  raises published_revision (never down, never past revision)
--    Allowed for the current organization's active STAFF, or a learner for a cohort in which
--    they have a visible enrollment (learner-triggered changes publish their own cohort).
-- The app role can only SELECT the table (staff, RLS); it cannot write it.
-- =====================================================================================

REVOKE ALL ON public.cohort_progress_revisions FROM PUBLIC, credentialtrack_app;
GRANT SELECT ON public.cohort_progress_revisions TO credentialtrack_app;
-- The RLS helper role owns the triggers/functions below.
GRANT SELECT, INSERT, UPDATE ON public.cohort_progress_revisions TO credentialtrack_rls;
GRANT SELECT ON public.completions TO credentialtrack_rls;

ALTER TABLE public.cohort_progress_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cohort_progress_revisions FORCE ROW LEVEL SECURITY;

CREATE POLICY cohort_progress_revisions_select ON public.cohort_progress_revisions
  FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id,
               ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]));
-- RLS helper role (0014 pattern).
CREATE POLICY rls_helper_all ON public.cohort_progress_revisions AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- -------------------------------------------------------------------- the counter
-- Raises the revision of each (organization, cohort) pair once, in cohort-id order.
CREATE FUNCTION app.bump_progress_revisions(p_orgs uuid[], p_cohorts uuid[]) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    INSERT INTO public.cohort_progress_revisions AS r (organization_id, cohort_id, revision)
    SELECT DISTINCT u.org_id, u.cohort_id, 1::bigint
      FROM unnest(p_orgs, p_cohorts) AS u(org_id, cohort_id)
     WHERE u.org_id IS NOT NULL AND u.cohort_id IS NOT NULL
     ORDER BY u.cohort_id, u.org_id
    ON CONFLICT (organization_id, cohort_id)
      DO UPDATE SET revision = r.revision + 1, updated_at = now() $$;

-- One trigger function per table (statement level; `changed` = the new rows).
CREATE FUNCTION app.progress_bump_hour_entries() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  PERFORM app.bump_progress_revisions(array_agg(e.organization_id), array_agg(e.cohort_id))
     FROM changed n
     JOIN public.enrollments e ON e.organization_id = n.organization_id AND e.id = n.enrollment_id;
  RETURN NULL;
END $$;

CREATE FUNCTION app.progress_bump_enrollments() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  PERFORM app.bump_progress_revisions(array_agg(n.organization_id), array_agg(n.cohort_id))
     FROM changed n;
  RETURN NULL;
END $$;

CREATE FUNCTION app.progress_bump_completions() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  PERFORM app.bump_progress_revisions(array_agg(e.organization_id), array_agg(e.cohort_id))
     FROM changed n
     JOIN public.enrollments e ON e.organization_id = n.organization_id AND e.id = n.enrollment_id;
  RETURN NULL;
END $$;

CREATE FUNCTION app.progress_bump_cohorts() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  PERFORM app.bump_progress_revisions(array_agg(n.organization_id), array_agg(n.id))
     FROM changed n;
  RETURN NULL;
END $$;

-- A requirement change affects EVERY cohort of its program.
CREATE FUNCTION app.progress_bump_requirements() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  PERFORM app.bump_progress_revisions(array_agg(c.organization_id), array_agg(c.id))
     FROM changed n
     JOIN public.cohorts c ON c.organization_id = n.organization_id AND c.program_id = n.program_id;
  RETURN NULL;
END $$;

-- --------------------------------------------------------------- publisher reads
-- May the CALLER publish this cohort's progress? Current organization; active staff, or a
-- learner with a visible enrollment in the cohort. (Internal: used by the functions below.)
CREATE FUNCTION app.can_publish_cohort_progress(p_org_id uuid, p_cohort_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT p_org_id = app.current_org_id()
           AND (app.has_org_role(p_org_id,
                  ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
                OR EXISTS (SELECT 1 FROM public.enrollments e
                            WHERE e.organization_id = p_org_id
                              AND e.cohort_id = p_cohort_id
                              AND e.user_id = app.current_user_id()
                              AND app.learner_can_view_hours(p_org_id, e.id))) $$;

-- Anonymous progress inputs of one cohort and its revision - ONE statement, so one snapshot.
-- Deliberately WITHOUT names, e-mails, notes or user ids. NULL when not allowed / not found.
CREATE FUNCTION app.cohort_progress_inputs(p_org_id uuid, p_cohort_id uuid) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT jsonb_build_object(
      'revision', coalesce((SELECT r.revision FROM public.cohort_progress_revisions r
                             WHERE r.organization_id = c.organization_id AND r.cohort_id = c.id), 0),
      'requirements', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', q.id, 'kind', q.kind, 'minMinutes', q.min_minutes,
                                            'courseId', q.course_id, 'moduleId', q.module_id)
                         ORDER BY q.id)
          FROM public.credential_requirements q
         WHERE q.organization_id = c.organization_id AND q.program_id = c.program_id
           AND q.status = 'active'), '[]'::jsonb),
      'enrollments', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                 'id', e.id, 'status', e.status,
                 'approvedMinutes', coalesce(h.approved, 0), 'pendingMinutes', coalesce(h.pending, 0))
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
         WHERE e.organization_id = c.organization_id AND e.cohort_id = c.id), '[]'::jsonb))
      FROM public.cohorts c
     WHERE c.organization_id = p_org_id AND c.id = p_cohort_id
       AND app.can_publish_cohort_progress(p_org_id, p_cohort_id) $$;

-- Cohorts of the current organization with unpublished revisions that the caller may publish.
CREATE FUNCTION app.pending_progress_cohorts(p_org_id uuid, p_limit integer)
  RETURNS TABLE (cohort_id uuid, revision bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT r.cohort_id, r.revision
      FROM public.cohort_progress_revisions r
     WHERE p_org_id = app.current_org_id()
       AND r.organization_id = p_org_id
       AND r.revision > r.published_revision
       AND app.can_publish_cohort_progress(p_org_id, r.cohort_id)
     ORDER BY r.cohort_id
     LIMIT least(greatest(p_limit, 1), 100) $$;

-- Records a successful publish: raises published_revision, never lowers it, never past revision.
CREATE FUNCTION app.mark_progress_published(p_org_id uuid, p_cohort_id uuid, p_revision bigint)
  RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    UPDATE public.cohort_progress_revisions r
       SET published_revision = greatest(r.published_revision, least(p_revision, r.revision))
     WHERE r.organization_id = p_org_id AND r.cohort_id = p_cohort_id
       AND app.can_publish_cohort_progress(p_org_id, p_cohort_id) $$;

REVOKE ALL ON FUNCTION app.bump_progress_revisions(uuid[], uuid[]),
  app.progress_bump_hour_entries(), app.progress_bump_enrollments(),
  app.progress_bump_completions(), app.progress_bump_cohorts(), app.progress_bump_requirements(),
  app.can_publish_cohort_progress(uuid, uuid), app.cohort_progress_inputs(uuid, uuid),
  app.pending_progress_cohorts(uuid, integer), app.mark_progress_published(uuid, uuid, bigint)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cohort_progress_inputs(uuid, uuid),
  app.pending_progress_cohorts(uuid, integer), app.mark_progress_published(uuid, uuid, bigint)
  TO credentialtrack_app;
GRANT EXECUTE ON FUNCTION app.progress_bump_hour_entries(), app.progress_bump_enrollments(),
  app.progress_bump_completions(), app.progress_bump_cohorts(), app.progress_bump_requirements()
  TO credentialtrack_owner;
RESET ROLE;

-- ---------------------------------------------------------------------- triggers
-- Statement level with transition tables (one per event: PostgreSQL requires that).
CREATE TRIGGER progress_bump_insert AFTER INSERT ON public.hour_entries
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_hour_entries();
CREATE TRIGGER progress_bump_update AFTER UPDATE ON public.hour_entries
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_hour_entries();
CREATE TRIGGER progress_bump_insert AFTER INSERT ON public.enrollments
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_enrollments();
CREATE TRIGGER progress_bump_update AFTER UPDATE ON public.enrollments
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_enrollments();
CREATE TRIGGER progress_bump_insert AFTER INSERT ON public.completions
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_completions();
CREATE TRIGGER progress_bump_update AFTER UPDATE ON public.completions
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_completions();
CREATE TRIGGER progress_bump_insert AFTER INSERT ON public.cohorts
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_cohorts();
CREATE TRIGGER progress_bump_update AFTER UPDATE ON public.cohorts
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_cohorts();
CREATE TRIGGER progress_bump_insert AFTER INSERT ON public.credential_requirements
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_requirements();
CREATE TRIGGER progress_bump_update AFTER UPDATE ON public.credential_requirements
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
  EXECUTE FUNCTION app.progress_bump_requirements();