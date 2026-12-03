-- =====================================================================================
-- Reviewer names on the learner's own approved-hours ledger (Stage 10.6, approved 0023).
--
-- Learners cannot read other members (users RLS: app.shares_current_org is staff only). This
-- trusted function returns ONLY the display name of the person who approved each of the CALLING
-- learner's own ledger entries - nothing else (no user id, no email):
--   - only in the caller's current organization (p_org_id must match the RLS context)
--   - only entries whose learner is the caller, while app.learner_can_view_hours allows (the
--     same rule as RLS on hour_entries for learners)
--   - only approved or revoked entries (the ledger); never submitted/rejected/withdrawn
--   - only while the reviewer is still a member of this organization (staff see the same:
--     users RLS hides people who are not members any more)
-- Unknown, other learners', other organizations' or not-visible entry ids return no row.
-- Read only: no locks, no audit. Nothing else changes.
--
-- Status is compared as text: on a fresh database every pending migration runs in ONE
-- transaction, and 0022 adds the 'revoked' enum value in that same transaction.
-- =====================================================================================

SET ROLE credentialtrack_rls;

CREATE FUNCTION app.my_hour_reviewer_names(p_org_id uuid, p_entry_ids uuid[])
  RETURNS TABLE (entry_id uuid, reviewer_name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT h.id, u.name::text
          FROM public.hour_entries h
          JOIN public.users u ON u.id = h.reviewed_by_user_id
         WHERE p_org_id = app.current_org_id()
           AND app.current_user_id() IS NOT NULL
           AND h.organization_id = p_org_id
           AND h.id = ANY (p_entry_ids)
           AND h.learner_user_id = app.current_user_id()
           AND h.status::text IN ('approved', 'revoked')
           AND app.learner_can_view_hours(p_org_id, h.enrollment_id)
           AND EXISTS (SELECT 1 FROM public.memberships m
                        WHERE m.organization_id = p_org_id
                          AND m.user_id = h.reviewed_by_user_id)
         ORDER BY h.id $$;

REVOKE ALL ON FUNCTION app.my_hour_reviewer_names(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.my_hour_reviewer_names(uuid, uuid[]) TO credentialtrack_app;

RESET ROLE;
