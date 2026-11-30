-- =====================================================================================
-- RLS helper role without BYPASSRLS (Stage 7.7: Amazon RDS compatibility)
--
-- Why: the SECURITY DEFINER helper functions used by the RLS policies (app.has_org_role,
-- app.is_org_member, the enrollment/hours/trainer triggers, ...) run as credentialtrack_rls.
-- Until now that role had the BYPASSRLS attribute so the helpers could read and update rows
-- without re-triggering the same policies. On Amazon RDS no role we control can hold
-- BYPASSRLS (only AWS's internal rdsadmin is a real superuser), so the role could not be
-- created there.
--
-- Fix: every table with row-level security gets ONE permissive policy that applies ONLY to
-- credentialtrack_rls and allows all rows. Together with the role's existing, narrow table
-- privileges (mostly SELECT, a few UPDATE columns and audit INSERTs - unchanged) this gives
-- the helpers exactly the access BYPASSRLS gave, without any superuser attribute.
--
-- Safety:
--   - The policies are `TO credentialtrack_rls` only. credentialtrack_app is never a member of
--     that role (bootstrap and `npm run db:check` verify it) and cannot SET ROLE to it, so the
--     app's access is unchanged: its own policies still decide every row it sees.
--   - credentialtrack_rls cannot log in. Only the owner role may SET ROLE to it (migrations).
--   - Works whether or not the role still has BYPASSRLS (existing local databases): with the
--     attribute the policies are simply not needed. `npm run db:bootstrap` removes it locally so
--     local, CI and RDS behave the same.
-- New tables with RLS whose rows the helpers touch must add the same policy in their own
-- migration (tests/db/rls-helper-role.test.ts fails otherwise).
-- =====================================================================================
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
     ORDER BY c.relname
  LOOP
    -- Re-runnable: replaces a same-named policy instead of failing (e.g. applied by hand).
    EXECUTE format('DROP POLICY IF EXISTS rls_helper_all ON public.%I', t.relname);
    EXECUTE format(
      'CREATE POLICY rls_helper_all ON public.%I AS PERMISSIVE FOR ALL TO credentialtrack_rls '
      'USING (true) WITH CHECK (true)',
      t.relname);
  END LOOP;
END $$;
