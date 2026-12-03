CREATE INDEX "audit_events_target_idx" ON "audit_events" USING btree ("organization_id","target_type","target_id");--> statement-breakpoint
-- =====================================================================================
-- Hours audit history (Stage 10.7). READ ONLY: no locks, no writes, no audit of the reading.
--
-- Coordinators and assessors cannot read audit_events (RLS: owners/admins only, 0006), and
-- learners never can. These trusted functions return ONE hour entry's history, deciding in the
-- database who may see what:
--
--   app.hours_entry_history     staff (owner/admin/coordinator/assessor = enrollments:view):
--                               every hours.* event of an entry of THEIR organization, with the
--                               actor (name only while still a member) and an ALLOWLIST of
--                               detail keys (ids, minutes, category, changed fields, status
--                               change, reviewer ids) - never free text, whatever a row holds.
--   app.my_hours_entry_history  the entry's OWN learner, while app.learner_can_view_hours allows:
--                               status history only (submitted, updated, withdrawn, approved,
--                               rejected, approval_revoked) - no actor, no details, and no
--                               reviewer assignment events (internal).
--
-- Both: the organization must be the caller's current one; another organization's, unknown or
-- not-visible entries return no rows. Chronological, ties broken by the event id.
-- =====================================================================================

-- The history functions read audit rows (the helper role already has its rls_helper_all policy
-- on audit_events, 0014; until now it could only INSERT).
GRANT SELECT ON public.audit_events TO credentialtrack_rls;

SET ROLE credentialtrack_rls;

-- Only these detail keys ever leave the database through the history functions.
CREATE FUNCTION app.hours_audit_safe_details(p_details jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
          FROM jsonb_each(COALESCE(p_details, '{}'::jsonb)) AS e
         WHERE e.key IN ('entryId', 'enrollmentId', 'learnerUserId', 'minutes', 'category',
                         'fields', 'from', 'to', 'reviewerUserId', 'previousReviewerUserId') $$;

CREATE FUNCTION app.hours_entry_history(p_org_id uuid, p_entry_id uuid)
  RETURNS TABLE (event_id uuid, action text, created_at timestamptz, actor_user_id uuid,
                 actor_name text, details jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT a.id, a.action, a.created_at, a.actor_user_id,
               (SELECT u.name::text FROM public.users u
                 WHERE u.id = a.actor_user_id
                   AND EXISTS (SELECT 1 FROM public.memberships m
                                WHERE m.organization_id = p_org_id AND m.user_id = u.id)),
               app.hours_audit_safe_details(a.details)
          FROM public.audit_events a
         WHERE p_org_id = app.current_org_id()
           AND app.current_user_id() IS NOT NULL
           AND app.has_org_role(p_org_id,
                 ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
           AND EXISTS (SELECT 1 FROM public.hour_entries h
                        WHERE h.organization_id = p_org_id AND h.id = p_entry_id)
           AND a.organization_id = p_org_id
           AND a.target_type = 'hour_entry'
           AND a.target_id = p_entry_id::text
           AND a.action LIKE 'hours.%'
         ORDER BY a.created_at, a.id $$;

CREATE FUNCTION app.my_hours_entry_history(p_org_id uuid, p_entry_id uuid)
  RETURNS TABLE (event_id uuid, action text, created_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT a.id, a.action, a.created_at
          FROM public.hour_entries h
          JOIN public.audit_events a
            ON a.organization_id = h.organization_id
           AND a.target_type = 'hour_entry'
           AND a.target_id = h.id::text
         WHERE p_org_id = app.current_org_id()
           AND app.current_user_id() IS NOT NULL
           AND h.organization_id = p_org_id
           AND h.id = p_entry_id
           AND h.learner_user_id = app.current_user_id()
           AND app.learner_can_view_hours(p_org_id, h.enrollment_id)
           AND a.action IN ('hours.submitted', 'hours.updated', 'hours.withdrawn', 'hours.approved',
                            'hours.rejected', 'hours.approval_revoked')
         ORDER BY a.created_at, a.id $$;

REVOKE ALL ON FUNCTION app.hours_audit_safe_details(jsonb),
  app.hours_entry_history(uuid, uuid), app.my_hours_entry_history(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.hours_entry_history(uuid, uuid),
  app.my_hours_entry_history(uuid, uuid) TO credentialtrack_app;

RESET ROLE;
