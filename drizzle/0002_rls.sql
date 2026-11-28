-- =====================================================================================
-- 0002_rls.sql - Row-level security (hand-written, reviewed). Stage 5, Step 5.2.
-- Runs as credentialtrack_owner.
--
-- HOW TENANT CONTEXT WORKS
--   For every request the server opens a transaction and sets (transaction-local):
--     app.user_id      users.id of the signed-in user
--     app.org_id       organizations.id of the organization in the URL (/org/<slug>)
--     app.cognito_sub  Cognito "sub" (only needed to create/update the user row at sign-in)
--   If a setting is missing, the helper returns NULL, every comparison is false, and
--   NO ROWS are visible or writable  ->  policies FAIL CLOSED.
--
-- ROLES
--   credentialtrack_app   runtime role: subject to every policy below (NOBYPASSRLS).
--   credentialtrack_owner owns the tables; FORCE ROW LEVEL SECURITY + no policies for it
--                         means it sees no rows either (it only runs migrations).
--   credentialtrack_rls   NOLOGIN, BYPASSRLS: owns the SECURITY DEFINER helper functions
--                         below so policies can check memberships without infinite
--                         recursion. Helpers return only booleans / the caller's own values.
-- =====================================================================================

-- ------------------------------------------------------------------ helper schema
CREATE SCHEMA app;
REVOKE ALL ON SCHEMA app FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO credentialtrack_app, credentialtrack_rls;
GRANT CREATE ON SCHEMA app TO credentialtrack_rls; -- required to own functions in it
GRANT USAGE ON SCHEMA public TO credentialtrack_rls;

-- The helper role may READ what the checks need (it bypasses RLS) and may only mark
-- invitations as accepted (see memberships_accept_invitation).
GRANT SELECT ON public.users, public.organizations, public.memberships, public.invitations
  TO credentialtrack_rls;
GRANT UPDATE (accepted_at, accepted_by_user_id) ON public.invitations TO credentialtrack_rls;

-- ------------------------------------------------------ session context (invoker)
CREATE FUNCTION app.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

CREATE FUNCTION app.current_org_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;

CREATE FUNCTION app.current_cognito_sub() RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('app.cognito_sub', true), '') $$;

-- True for superusers and the migration owner (seeds, admin scripts). Uses session_user
-- (the login role), so it is also correct inside SECURITY DEFINER functions.
CREATE FUNCTION app.is_privileged_session() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT COALESCE((SELECT r.rolsuper OR r.rolname = 'credentialtrack_owner'
                         FROM pg_roles r WHERE r.rolname = session_user), false) $$;

-- --------------------------------------- membership checks (SECURITY DEFINER, rls)
CREATE FUNCTION app.is_platform_admin() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT COALESCE((SELECT u.is_platform_admin FROM public.users u
                         WHERE u.id = app.current_user_id()), false) $$;

CREATE FUNCTION app.has_org_role(p_org_id uuid, p_roles public.member_role[]) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.memberships m
                       WHERE m.organization_id = p_org_id
                         AND m.user_id = app.current_user_id()
                         AND m.status = 'active'
                         AND m.role = ANY (p_roles)) $$;

CREATE FUNCTION app.is_org_member(p_org_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT app.has_org_role(p_org_id, enum_range(NULL::public.member_role)) $$;

-- The signed-in user's own email (used to match their invitations).
CREATE FUNCTION app.current_user_email() RETURNS public.citext
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT u.email FROM public.users u WHERE u.id = app.current_user_id() $$;

-- Does p_user_id belong to the current organization, and may the caller view its members?
-- (Same rule as the member list: staff only - learners do not see other members.)
CREATE FUNCTION app.shares_current_org(p_user_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT app.has_org_role(app.current_org_id(),
                 ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[])
           AND EXISTS (SELECT 1 FROM public.memberships m
                       WHERE m.organization_id = app.current_org_id()
                         AND m.user_id = p_user_id) $$;

-- Creator bootstrap: the caller created this organization and it has no members yet.
CREATE FUNCTION app.is_org_creator_without_members(p_org_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.organizations o
                       WHERE o.id = p_org_id AND o.created_by_user_id = app.current_user_id())
           AND NOT EXISTS (SELECT 1 FROM public.memberships m
                           WHERE m.organization_id = p_org_id) $$;

-- Does the caller (by their verified email) have an open invitation for this org + role?
CREATE FUNCTION app.has_open_invitation(p_org_id uuid, p_role public.member_role) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT EXISTS (SELECT 1 FROM public.invitations i
                       WHERE i.organization_id = p_org_id
                         AND i.role = p_role
                         AND i.email = app.current_user_email()
                         AND i.accepted_at IS NULL
                         AND i.revoked_at IS NULL
                         AND i.expires_at > now()) $$;

-- ----------------------------------------------------------------- guard triggers
-- Timestamps are always set by the database, never trusted from the application.
CREATE FUNCTION app.touch_timestamps() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
  ELSE
    NEW.created_at := OLD.created_at;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE FUNCTION app.set_created_at() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
  ELSE
    NEW.created_at := OLD.created_at;
  END IF;
  RETURN NEW;
END $$;

-- users: nobody but an administrator can grant Platform Admin or change the Cognito link.
CREATE FUNCTION app.users_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF app.is_privileged_session() THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NEW.is_platform_admin THEN
    RAISE EXCEPTION 'is_platform_admin cannot be set by the application' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.is_platform_admin IS DISTINCT FROM OLD.is_platform_admin
                           OR NEW.cognito_sub IS DISTINCT FROM OLD.cognito_sub) THEN
    RAISE EXCEPTION 'is_platform_admin and cognito_sub cannot be changed by the application'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- organizations: only a Platform Admin can suspend/reactivate; creator is immutable.
CREATE FUNCTION app.organizations_guard() RETURNS trigger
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
  RETURN NEW;
END $$;

-- memberships: owner protection and "at least one active owner" (sees ALL rows: rls owner).
CREATE FUNCTION app.memberships_guard() RETURNS trigger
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

  IF NOT app.is_privileged_session() THEN
    IF TG_OP = 'UPDATE' AND (NEW.organization_id <> OLD.organization_id OR NEW.user_id <> OLD.user_id) THEN
      RAISE EXCEPTION 'organization_id and user_id cannot be changed' USING ERRCODE = '42501';
    END IF;

    v_actor_is_owner := app.has_org_role(v_org, ARRAY['owner']::public.member_role[])
                        OR app.is_platform_admin();

    -- Granting the owner role: owners / platform admins, the creator's first membership,
    -- or accepting an owner invitation.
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

-- When someone joins, close their matching open invitation (so it cannot be reused).
CREATE FUNCTION app.memberships_accept_invitation() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  UPDATE public.invitations i
     SET accepted_at = now(), accepted_by_user_id = NEW.user_id
   WHERE i.organization_id = NEW.organization_id
     AND i.email = (SELECT u.email FROM public.users u WHERE u.id = NEW.user_id)
     AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
  RETURN NEW;
END $$;

-- invitations: start open, max 30 days, owner invitations only from owners, closed is final.
CREATE FUNCTION app.invitations_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  -- Administrators, and the trusted memberships_accept_invitation trigger (runs as rls).
  IF app.is_privileged_session() OR current_user = 'credentialtrack_rls' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.accepted_at IS NOT NULL OR NEW.accepted_by_user_id IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'A new invitation must be open' USING ERRCODE = '42501';
    END IF;
    IF NEW.expires_at > now() + interval '30 days' THEN
      RAISE EXCEPTION 'Invitations can be valid for at most 30 days' USING ERRCODE = '23514';
    END IF;
    IF NEW.role = 'owner' AND NOT (app.has_org_role(NEW.organization_id, ARRAY['owner']::public.member_role[])
                                   OR app.is_platform_admin()) THEN
      RAISE EXCEPTION 'Only an owner can invite another owner' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF OLD.accepted_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'A closed invitation cannot be changed' USING ERRCODE = '42501';
    END IF;
    IF NEW.accepted_by_user_id IS NOT NULL AND NEW.accepted_by_user_id IS DISTINCT FROM app.current_user_id() THEN
      RAISE EXCEPTION 'An invitation can only be accepted by the invited user' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Lock down EXECUTE (must happen BEFORE handing ownership to the helper role).
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO credentialtrack_app, credentialtrack_rls;

-- Hand the definer helpers to the BYPASSRLS helper role.
ALTER FUNCTION app.is_platform_admin() OWNER TO credentialtrack_rls;
ALTER FUNCTION app.has_org_role(uuid, public.member_role[]) OWNER TO credentialtrack_rls;
ALTER FUNCTION app.is_org_member(uuid) OWNER TO credentialtrack_rls;
ALTER FUNCTION app.current_user_email() OWNER TO credentialtrack_rls;
ALTER FUNCTION app.shares_current_org(uuid) OWNER TO credentialtrack_rls;
ALTER FUNCTION app.is_org_creator_without_members(uuid) OWNER TO credentialtrack_rls;
ALTER FUNCTION app.has_open_invitation(uuid, public.member_role) OWNER TO credentialtrack_rls;
ALTER FUNCTION app.memberships_guard() OWNER TO credentialtrack_rls;
ALTER FUNCTION app.memberships_accept_invitation() OWNER TO credentialtrack_rls;

-- Changing ownership moves the old owner's own privileges to the new owner, so the
-- migration owner needs EXECUTE re-granted (by the new owner) to attach these triggers.
SET ROLE credentialtrack_rls;
GRANT EXECUTE ON FUNCTION app.memberships_guard(), app.memberships_accept_invitation()
  TO credentialtrack_owner;
RESET ROLE;

-- ------------------------------------------------------------------------ triggers
CREATE TRIGGER users_timestamps BEFORE INSERT OR UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER users_guard BEFORE INSERT OR UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION app.users_guard();

CREATE TRIGGER organizations_timestamps BEFORE INSERT OR UPDATE ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER organizations_guard BEFORE UPDATE ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION app.organizations_guard();

CREATE TRIGGER memberships_timestamps BEFORE INSERT OR UPDATE ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER memberships_guard BEFORE INSERT OR UPDATE OR DELETE ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION app.memberships_guard();
CREATE TRIGGER memberships_accept_invitation AFTER INSERT ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION app.memberships_accept_invitation();

CREATE TRIGGER invitations_created_at BEFORE INSERT OR UPDATE ON public.invitations
  FOR EACH ROW EXECUTE FUNCTION app.set_created_at();
CREATE TRIGGER invitations_guard BEFORE INSERT OR UPDATE ON public.invitations
  FOR EACH ROW EXECUTE FUNCTION app.invitations_guard();

CREATE TRIGGER audit_events_created_at BEFORE INSERT ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION app.set_created_at();

-- ------------------------------------------------- table privileges (app role)
-- Replace the broad default grants with exactly what the app needs.
REVOKE ALL ON public.users, public.organizations, public.memberships, public.invitations,
              public.audit_events FROM credentialtrack_app;

GRANT SELECT, INSERT ON public.users TO credentialtrack_app;
GRANT UPDATE (email, name, last_sign_in_at) ON public.users TO credentialtrack_app;

GRANT SELECT, INSERT, DELETE ON public.organizations TO credentialtrack_app;
GRANT UPDATE (name, slug, status) ON public.organizations TO credentialtrack_app;

GRANT SELECT, INSERT, DELETE ON public.memberships TO credentialtrack_app;
GRANT UPDATE (role, status) ON public.memberships TO credentialtrack_app;

GRANT SELECT, INSERT, DELETE ON public.invitations TO credentialtrack_app;
GRANT UPDATE (accepted_at, accepted_by_user_id, revoked_at) ON public.invitations TO credentialtrack_app;

-- Audit log is append-only for the application.
GRANT SELECT, INSERT ON public.audit_events TO credentialtrack_app;

-- --------------------------------------------------------- enable + FORCE RLS
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE public.invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_events FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------- policies
-- users: yourself; members of your current organization; Platform Admin sees all.
CREATE POLICY users_select ON public.users FOR SELECT TO credentialtrack_app
  USING (id = app.current_user_id()
         OR cognito_sub = app.current_cognito_sub()
         OR app.shares_current_org(id)
         OR app.is_platform_admin());
-- Sign-in creates/updates only your own row (matched by the verified Cognito sub).
CREATE POLICY users_insert ON public.users FOR INSERT TO credentialtrack_app
  WITH CHECK (cognito_sub = app.current_cognito_sub());
CREATE POLICY users_update ON public.users FOR UPDATE TO credentialtrack_app
  USING (id = app.current_user_id() OR cognito_sub = app.current_cognito_sub())
  WITH CHECK (id = app.current_user_id() OR cognito_sub = app.current_cognito_sub());

-- organizations: visible to members (and Platform Admin). Anyone signed in may create one.
CREATE POLICY organizations_select ON public.organizations FOR SELECT TO credentialtrack_app
  USING (app.is_org_member(id) OR app.is_platform_admin());
CREATE POLICY organizations_insert ON public.organizations FOR INSERT TO credentialtrack_app
  WITH CHECK (created_by_user_id = app.current_user_id() AND status = 'active');
CREATE POLICY organizations_update ON public.organizations FOR UPDATE TO credentialtrack_app
  USING (app.has_org_role(id, ARRAY['owner', 'admin']::public.member_role[]) OR app.is_platform_admin())
  WITH CHECK (app.has_org_role(id, ARRAY['owner', 'admin']::public.member_role[]) OR app.is_platform_admin());
CREATE POLICY organizations_delete ON public.organizations FOR DELETE TO credentialtrack_app
  USING (app.has_org_role(id, ARRAY['owner']::public.member_role[]) OR app.is_platform_admin());

-- memberships: your own rows (org picker); staff of the CURRENT org see its members.
CREATE POLICY memberships_select ON public.memberships FOR SELECT TO credentialtrack_app
  USING (user_id = app.current_user_id()
         OR (organization_id = app.current_org_id()
             AND app.has_org_role(organization_id,
                   ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]))
         OR app.is_platform_admin());
CREATE POLICY memberships_insert ON public.memberships FOR INSERT TO credentialtrack_app
  WITH CHECK (
    -- owner/admin adds a member to the current organization
    (organization_id = app.current_org_id()
     AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
    -- creator becomes the first owner of the organization they just created
    OR (user_id = app.current_user_id() AND role = 'owner'
        AND app.is_org_creator_without_members(organization_id))
    -- accepting an open invitation for exactly this role
    OR (user_id = app.current_user_id() AND app.has_open_invitation(organization_id, role))
    OR app.is_platform_admin());
CREATE POLICY memberships_update ON public.memberships FOR UPDATE TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR app.is_platform_admin())
  WITH CHECK ((organization_id = app.current_org_id()
               AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
              OR app.is_platform_admin());
CREATE POLICY memberships_delete ON public.memberships FOR DELETE TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR user_id = app.current_user_id() -- leave an organization
         OR app.is_platform_admin());

-- invitations: owners/admins of the CURRENT org manage them; invitees see their own open ones.
CREATE POLICY invitations_select ON public.invitations FOR SELECT TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR (email = app.current_user_email()
             AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now())
         OR app.is_platform_admin());
CREATE POLICY invitations_insert ON public.invitations FOR INSERT TO credentialtrack_app
  WITH CHECK (((organization_id = app.current_org_id()
                AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
               OR app.is_platform_admin())
              AND invited_by_user_id = app.current_user_id());
CREATE POLICY invitations_update ON public.invitations FOR UPDATE TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR (email = app.current_user_email()
             AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now())
         OR app.is_platform_admin())
  WITH CHECK ((organization_id = app.current_org_id()
               AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
              OR (email = app.current_user_email() AND accepted_by_user_id = app.current_user_id())
              OR app.is_platform_admin());
CREATE POLICY invitations_delete ON public.invitations FOR DELETE TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR app.is_platform_admin());

-- audit_events: owners/admins of the CURRENT org read; members of it append as themselves.
CREATE POLICY audit_events_select ON public.audit_events FOR SELECT TO credentialtrack_app
  USING ((organization_id = app.current_org_id()
          AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]))
         OR app.is_platform_admin());
CREATE POLICY audit_events_insert ON public.audit_events FOR INSERT TO credentialtrack_app
  WITH CHECK (actor_user_id = app.current_user_id()
              AND ((organization_id = app.current_org_id() AND app.is_org_member(organization_id))
                   OR app.is_platform_admin()));
