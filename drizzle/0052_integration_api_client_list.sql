-- =====================================================================================
-- Stage 13.2 Gate 2 - API clients of one integration with their reserved Cognito client name.
-- UpdateUserPoolClient resets settings that are left out, so the web app must send each client's
-- full configuration, including its name ct-<reservation task id>. The web app cannot read
-- integration_cognito_tasks; this function returns the name of the CONFIRMED reservation only.
-- Metadata only: no secrets exist in either table. Web app (credentialtrack_app) only; same rules
-- as 0048 (SECURITY DEFINER, owner credentialtrack_rls, search_path pg_catalog, pg_temp).
-- =====================================================================================
SET ROLE credentialtrack_rls;

CREATE FUNCTION app.integration_api_client_list(p_org_id uuid, p_integration_id uuid)
  RETURNS TABLE (api_client_id uuid, cognito_client_id text, status text,
                 created_at timestamptz, revoked_at timestamptz, client_name text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.integrations i
                  WHERE i.organization_id = p_org_id AND i.id = p_integration_id) THEN
    RAISE EXCEPTION 'Integration not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY
    SELECT c.id, c.cognito_client_id, c.status, c.created_at, c.revoked_at,
           (SELECT 'ct-' || t.id::text FROM public.integration_cognito_tasks t
             WHERE t.organization_id = c.organization_id AND t.integration_id = c.integration_id
               AND t.kind = 'create' AND t.outcome = 'confirmed'
               AND t.cognito_client_id = c.cognito_client_id
             LIMIT 1)
      FROM public.integration_api_clients c
     WHERE c.organization_id = p_org_id AND c.integration_id = p_integration_id
     ORDER BY c.created_at DESC, c.id;
END $$;

REVOKE ALL ON FUNCTION app.integration_api_client_list(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.integration_api_client_list(uuid, uuid) TO credentialtrack_app;

RESET ROLE;
