-- =====================================================================================
-- 0006_suspension_and_admin_least_privilege.sql - Stage 5 security review, two findings.
-- Runs as credentialtrack_owner. Regression tests: tests/db/suspended-rls.test.ts and
-- tests/db/platform-admin-limits.test.ts.
--
-- FINDING 1 - suspended organizations were only blocked by the application.
--   The membership helpers checked that the MEMBERSHIP is active, never the ORGANIZATION.
--   Fix: membership-based access requires organizations.status = 'active'. Members may still
--   see the organization row itself (to show "Organization suspended") and their own
--   membership, but no other tenant data, and they can change nothing.
--
-- FINDING 2 - Platform Admin had far more database access than the admin pages use.
--   Before: read/change/delete any membership or invitation, read every audit log, delete
--   or rename organizations, and the owner guard treated an admin as an owner.
--   After (least privilege), a Platform Admin can only:
--     - see organization rows, and member COUNTS (app.admin_member_count)
--     - see the members (and their user rows) of ONE organization, in that org's context
--     - create an OWNER invitation for an organization it created that has no members yet
--     - see the invitations it created itself
--     - change an organization's STATUS (suspend / reactivate) - not its name or URL
--     - write the five admin audit event types, as itself
--   No access to audit logs, other invitations, or (future) training data.
-- =====================================================================================

-- ------------------------------------------------------------------------------------
-- 1. Membership-based helpers now require an ACTIVE organization (owned by the RLS role).
-- ------------------------------------------------------------------------------------
SET ROLE credentialtrack_rls;

CREATE OR REPLACE FUNCTION app.has_org_role(p_org_id uuid, p_roles public.member_role[]) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.memberships m
                       JOIN public.organizations o ON o.id = m.organization_id
                       WHERE m.organization_id = p_org_id
                         AND m.user_id = app.current_user_id()
                         AND m.status = 'active'
                         AND m.role = ANY (p_roles)
                         AND o.status = 'active') $$;
-- (is_org_member and shares_current_org call has_org_role, so they follow automatically.)

CREATE OR REPLACE FUNCTION app.has_open_invitation(p_org_id uuid, p_role public.member_role) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.invitations i
                       JOIN public.organizations o ON o.id = i.organization_id
                       WHERE i.organization_id = p_org_id
                         AND i.role = p_role
                         AND i.email = app.current_user_email()
                         AND i.accepted_at IS NULL
                         AND i.revoked_at IS NULL
                         AND i.expires_at > now()
                         AND o.status = 'active') $$;

CREATE OR REPLACE FUNCTION app.is_invited_to(p_org_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.invitations i
                       JOIN public.organizations o ON o.id = i.organization_id
                       WHERE i.organization_id = p_org_id
                         AND i.email = app.current_user_email()
                         AND i.accepted_at IS NULL
                         AND i.revoked_at IS NULL
                         AND i.expires_at > now()
                         AND o.status = 'active') $$;

-- Owner guard (from 0005, with the per-organization lock): a Platform Admin is NO LONGER
-- treated as an owner. Only real, active owners of an active organization count.
CREATE OR REPLACE FUNCTION app.memberships_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_org uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
  v_actor_is_owner boolean;
BEGIN
  -- Organization being deleted (cascade): nothing to protect.
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = v_org) THEN
    RETURN OLD;
  END IF;

  -- Serialize owner-related changes per organization (0005).
  IF (TG_OP IN ('UPDATE', 'DELETE') AND OLD.role = 'owner')
     OR (TG_OP IN ('INSERT', 'UPDATE') AND NEW.role = 'owner') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('credentialtrack.owners:' || v_org::text, 0));
  END IF;

  IF NOT app.is_privileged_session() THEN
    IF TG_OP = 'UPDATE' AND (NEW.organization_id <> OLD.organization_id OR NEW.user_id <> OLD.user_id) THEN
      RAISE EXCEPTION 'organization_id and user_id cannot be changed' USING ERRCODE = '42501';
    END IF;

    v_actor_is_owner := app.has_org_role(v_org, ARRAY['owner']::public.member_role[]);

    -- Granting the owner role: owners, the creator's first membership, or accepting an
    -- owner invitation.
    IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.role = 'owner' AND NOT v_actor_is_owner THEN
      IF NOT (TG_OP = 'INSERT' AND NEW.user_id = app.current_user_id()
              AND (app.is_org_creator_without_members(NEW.organization_id)
                   OR app.has_open_invitation(NEW.organization_id, 'owner'))) THEN
        RAISE EXCEPTION 'Only an owner can grant the owner role' USING ERRCODE = '42501';
      END IF;
    END IF;

    -- Changing or removing an existing owner (leaving yourself is allowed).
    IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.role = 'owner' AND NOT v_actor_is_owner
       AND NOT (TG_OP = 'DELETE' AND OLD.user_id = app.current_user_id()) THEN
      RAISE EXCEPTION 'Only an owner can change or remove an owner' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Every organization keeps at least one active owner (applies to everyone).
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.role = 'owner' AND OLD.status = 'active'
       AND (TG_OP = 'DELETE' OR NEW.role <> 'owner' OR NEW.status <> 'active')
       AND NOT EXISTS (SELECT 1 FROM public.memberships m
                       WHERE m.organization_id = OLD.organization_id AND m.id <> OLD.id
                         AND m.role = 'owner' AND m.status = 'active') THEN
      RAISE EXCEPTION 'An organization must keep at least one active owner' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

RESET ROLE;

-- ------------------------------------------------------------------------------------
-- 2. New narrow helpers (created here, then handed to the RLS role like the others).
-- ------------------------------------------------------------------------------------

-- Organization row visibility for members, whatever the organization's status
-- (so the app can show "Organization suspended"). Grants nothing else.
CREATE FUNCTION app.is_org_member_any_status(p_org_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.memberships m
                       WHERE m.organization_id = p_org_id
                         AND m.user_id = app.current_user_id()
                         AND m.status = 'active') $$;

CREATE FUNCTION app.is_org_active(p_org_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.organizations o
                       WHERE o.id = p_org_id AND o.status = 'active') $$;

-- Is p_user_id a member of the organization in the current request context?
CREATE FUNCTION app.is_member_of_current_org(p_user_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.memberships m
                       WHERE m.organization_id = app.current_org_id()
                         AND m.user_id = p_user_id) $$;

-- Active member COUNT for the admin organization list. Platform Admins only (else NULL).
CREATE FUNCTION app.admin_member_count(p_org_id uuid) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT CASE WHEN app.is_platform_admin() THEN
                 (SELECT count(*)::int FROM public.memberships m
                  WHERE m.organization_id = p_org_id AND m.status = 'active')
               END $$;

REVOKE ALL ON FUNCTION app.is_org_member_any_status(uuid), app.is_org_active(uuid),
  app.is_member_of_current_org(uuid), app.admin_member_count(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_org_member_any_status(uuid), app.is_org_active(uuid),
  app.is_member_of_current_org(uuid), app.admin_member_count(uuid)
  TO credentialtrack_app, credentialtrack_rls;
ALTER FUNCTION app.is_org_member_any_status(uuid) OWNER TO credentialtrack_rls;
ALTER FUNCTION app.is_org_active(uuid) OWNER TO credentialtrack_rls;
ALTER FUNCTION app.is_member_of_current_org(uuid) OWNER TO credentialtrack_rls;
ALTER FUNCTION app.admin_member_count(uuid) OWNER TO credentialtrack_rls;

-- ------------------------------------------------------------------------------------
-- 3. Organization guard (owned by the owner role): a Platform Admin acting without an
--    owner/admin role in the organization may change ONLY its status.
-- ------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.organizations_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF app.is_privileged_session() THEN RETURN NEW; END IF;
  IF NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id THEN
    RAISE EXCEPTION 'created_by_user_id cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT app.is_platform_admin() THEN
    RAISE EXCEPTION 'Only a platform admin can change organization status' USING ERRCODE = '42501';
  END IF;
  IF (NEW.name IS DISTINCT FROM OLD.name OR NEW.slug IS DISTINCT FROM OLD.slug)
     AND NOT app.has_org_role(OLD.id, ARRAY['owner', 'admin']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only an owner or admin can change the organization name or URL'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------------------------
-- 4. Policies.
-- ------------------------------------------------------------------------------------

-- users: Platform Admin sees only members of the organization in the current context.
DROP POLICY users_select ON public.users;
CREATE POLICY users_select ON public.users FOR SELECT TO credentialtrack_app
  USING (id = app.current_user_id()
         OR cognito_sub = app.current_cognito_sub()
         OR app.shares_current_org(id)
         OR (app.is_platform_admin() AND app.is_member_of_current_org(id)));

-- organizations: members see their organization row whatever its status (finding 1);
-- Platform Admin may no longer delete organizations (finding 2).
DROP POLICY organizations_select ON public.organizations;
CREATE POLICY organizations_select ON public.organizations FOR SELECT TO credentialtrack_app
  USING (app.is_org_member_any_status(id) OR app.is_invited_to(id) OR app.is_platform_admin());

DROP POLICY organizations_delete ON public.organizations;
CREATE POLICY organizations_delete ON public.organizations FOR DELETE TO credentialtrack_app
  USING (app.has_org_role(id, ARRAY['owner']::public.member_role[]));

-- memberships: Platform Admin may only READ, and only the current organization's.
DROP POLICY memberships_select ON public.memberships;
CREATE POLICY memberships_select ON public.memberships FOR SELECT TO credentialtrack_app
  USING (user_id = app.current_user_id()
         OR (organization_id = app.current_org_id()
             AND app.has_org_role(organization_id,
                   ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]))
         OR (app.is_platform_admin() AND organization_id = app.current_org_id()));

DROP POLICY memberships_insert ON public.memberships;
CREATE POLICY memberships_insert ON public.memberships FOR INSERT TO credentialtrack_app
  WITH CHECK (
    (organization_id = app.current_org_id()
     AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
    OR (user_id = app.current_user_id() AND role = 'owner'
        AND app.is_org_creator_without_members(organization_id))
    OR (user_id = app.current_user_id() AND app.has_open_invitation(organization_id, role)));

DROP POLICY memberships_update ON public.memberships;
CREATE POLICY memberships_update ON public.memberships FOR UPDATE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
  WITH CHECK (organization_id = app.current_org_id()
              AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));

DROP POLICY memberships_delete ON public.memberships;
CREATE POLICY memberships_delete ON public.memberships FOR DELETE TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR user_id = app.current_user_id()); -- leave an organization

-- invitations: invitees see/accept only invitations of ACTIVE organizations (finding 1);
-- Platform Admin sees only invitations it created and may only create the provider's
-- first owner invitation (finding 2).
DROP POLICY invitations_select ON public.invitations;
CREATE POLICY invitations_select ON public.invitations FOR SELECT TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR (email = app.current_user_email()
             AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
             AND app.is_org_active(organization_id))
         OR (app.is_platform_admin() AND invited_by_user_id = app.current_user_id()));

DROP POLICY invitations_insert ON public.invitations;
CREATE POLICY invitations_insert ON public.invitations FOR INSERT TO credentialtrack_app
  WITH CHECK (invited_by_user_id = app.current_user_id()
              AND ((organization_id = app.current_org_id()
                    AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
                   OR (app.is_platform_admin() AND role = 'owner'
                       AND app.is_org_creator_without_members(organization_id))));

DROP POLICY invitations_update ON public.invitations;
CREATE POLICY invitations_update ON public.invitations FOR UPDATE TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR (email = app.current_user_email()
             AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
             AND app.is_org_active(organization_id)))
  WITH CHECK ((organization_id = app.current_org_id()
               AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
              OR (email = app.current_user_email() AND accepted_by_user_id = app.current_user_id()));

DROP POLICY invitations_delete ON public.invitations;
CREATE POLICY invitations_delete ON public.invitations FOR DELETE TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));

-- audit_events: Platform Admin can no longer READ any audit log (compliance data) and may
-- only WRITE the five admin event types, as itself.
DROP POLICY audit_events_select ON public.audit_events;
CREATE POLICY audit_events_select ON public.audit_events FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));

DROP POLICY audit_events_insert ON public.audit_events;
CREATE POLICY audit_events_insert ON public.audit_events FOR INSERT TO credentialtrack_app
  WITH CHECK (actor_user_id = app.current_user_id()
              AND ((organization_id = app.current_org_id() AND app.is_org_member(organization_id))
                   OR (app.is_platform_admin()
                       AND action IN ('organization.created', 'invitation.created',
                                      'organization.suspended', 'organization.reactivated',
                                      'admin.members_viewed'))));
