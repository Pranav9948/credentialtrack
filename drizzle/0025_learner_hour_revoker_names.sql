-- =====================================================================================
-- Revoker names on the learner's own approved-hours ledger (Stage 10.6, Option A).
--
-- Extends app.my_hour_reviewer_names (0023) - the SAME function, not a second one - so it also
-- returns the display name of the person who REVOKED an approval (Stage 10.5). Migration 0023 is
-- left unchanged. Exactly the same rules as before:
--   - only in the caller's current organization (p_org_id must match the RLS context)
--   - only entries whose learner is the caller, while app.learner_can_view_hours allows (the
--     same rule as RLS on hour_entries for learners)
--   - only approved or revoked entries (the ledger); never submitted/rejected/withdrawn
--   - each name only while that person is still a member of this organization (staff see the
--     same: users RLS hides people who are not members any more)
--   - names only: no user ids, no emails
-- An entry with neither name visible returns no row (as in 0023). Unknown, other learners',
-- other organizations' or not-visible entry ids return no row. Read only: no locks, no audit.
--
-- Why DROP + CREATE: PostgreSQL cannot change the columns a function returns with
-- CREATE OR REPLACE. Nothing in the database depends on this function (only the app calls it),
-- and both statements run in this migration's transaction, so there is no moment without it.
-- It is recreated by the same owner (the RLS helper role) with the same settings and the same
-- grants: no PUBLIC execute, EXECUTE for the app role only.
-- Status is compared as text, as in 0022/0023.
-- =====================================================================================

SET ROLE credentialtrack_rls;

DROP FUNCTION app.my_hour_reviewer_names(uuid, uuid[]);

CREATE FUNCTION app.my_hour_reviewer_names(p_org_id uuid, p_entry_ids uuid[])
  RETURNS TABLE (entry_id uuid, reviewer_name text, revoker_name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT n.id, n.reviewer_name, n.revoker_name
          FROM (SELECT h.id,
                       (SELECT u.name::text FROM public.users u
                         WHERE u.id = h.reviewed_by_user_id
                           AND EXISTS (SELECT 1 FROM public.memberships m
                                        WHERE m.organization_id = p_org_id
                                          AND m.user_id = u.id)) AS reviewer_name,
                       (SELECT u.name::text FROM public.users u
                         WHERE u.id = h.revoked_by_user_id
                           AND EXISTS (SELECT 1 FROM public.memberships m
                                        WHERE m.organization_id = p_org_id
                                          AND m.user_id = u.id)) AS revoker_name
                  FROM public.hour_entries h
                 WHERE p_org_id = app.current_org_id()
                   AND app.current_user_id() IS NOT NULL
                   AND h.organization_id = p_org_id
                   AND h.id = ANY (p_entry_ids)
                   AND h.learner_user_id = app.current_user_id()
                   AND h.status::text IN ('approved', 'revoked')
                   AND app.learner_can_view_hours(p_org_id, h.enrollment_id)) n
         WHERE n.reviewer_name IS NOT NULL OR n.revoker_name IS NOT NULL
         ORDER BY n.id $$;

REVOKE ALL ON FUNCTION app.my_hour_reviewer_names(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.my_hour_reviewer_names(uuid, uuid[]) TO credentialtrack_app;

RESET ROLE;
