-- =====================================================================================
-- 0005_owner_change_lock.sql - Stage 5 security review fix. Runs as credentialtrack_owner.
--
-- BUG (race condition): two owners demoting/removing EACH OTHER at the same moment could
-- both pass the "another active owner exists" check (each transaction still saw the other
-- as owner, and they change different rows), leaving the organization with ZERO owners.
--
-- FIX: before any change that involves an owner membership, take a per-organization
-- transaction lock. The second change waits for the first to commit, and because the app
-- uses READ COMMITTED, its checks then see the committed result and refuse.
-- Only owner-related changes in the SAME organization wait; everything else is unaffected.
--
-- The function is owned by credentialtrack_rls, so it is replaced as that role
-- (the owner role may SET ROLE to it; grants and the trigger are preserved).
-- =====================================================================================

SET ROLE credentialtrack_rls;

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

  -- Serialize owner-related changes per organization (see header). Taken BEFORE any check,
  -- so every check below sees the latest committed owners.
  IF (TG_OP IN ('UPDATE', 'DELETE') AND OLD.role = 'owner')
     OR (TG_OP IN ('INSERT', 'UPDATE') AND NEW.role = 'owner') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('credentialtrack.owners:' || v_org::text, 0));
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

RESET ROLE;
