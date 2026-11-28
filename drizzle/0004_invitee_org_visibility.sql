-- =====================================================================================
-- 0004_invitee_org_visibility.sql - Stage 5, Step 5.6. Runs as credentialtrack_owner.
--
-- An invited person must be able to see WHICH organization invited them (name + URL)
-- before accepting. This adds exactly one rule to organizations_select:
--   "you may see an organization that has an OPEN, UNEXPIRED invitation for your
--    VERIFIED email" (users.email is NULL unless Cognito verified it - Step 5.3).
-- It does not grant membership, roles, or access to any other table.
-- =====================================================================================

CREATE FUNCTION app.is_invited_to(p_org_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.invitations i
                       WHERE i.organization_id = p_org_id
                         AND i.email = app.current_user_email()
                         AND i.accepted_at IS NULL
                         AND i.revoked_at IS NULL
                         AND i.expires_at > now()) $$;

-- Privileges first, then hand ownership to the BYPASSRLS helper role (as in 0002).
REVOKE ALL ON FUNCTION app.is_invited_to(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_invited_to(uuid) TO credentialtrack_app, credentialtrack_rls;
ALTER FUNCTION app.is_invited_to(uuid) OWNER TO credentialtrack_rls;

DROP POLICY organizations_select ON public.organizations;
CREATE POLICY organizations_select ON public.organizations FOR SELECT TO credentialtrack_app
  USING (app.is_org_member(id) OR app.is_invited_to(id) OR app.is_platform_admin());
