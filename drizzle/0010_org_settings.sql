ALTER TABLE "organizations" ADD COLUMN "contact_email" "citext";--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "contact_phone" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_contact_email_format" CHECK ("organizations"."contact_email" IS NULL OR (char_length("organizations"."contact_email") <= 320 AND "organizations"."contact_email"::text ~ '^[^@\s]+@[^@\s]+$'));--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_contact_phone_format" CHECK ("organizations"."contact_phone" IS NULL OR ("organizations"."contact_phone" ~ '^\+?[0-9 ()-]{6,30}$' AND char_length(regexp_replace("organizations"."contact_phone", '[^0-9]', '', 'g')) >= 6));
--> statement-breakpoint
-- =====================================================================================
-- Organization settings (Stage 7.1). Runs as credentialtrack_owner, inside the migration
-- transaction.
--   - contact_email / contact_phone: changeable by owners and admins only (guard below).
--   - The organization URL (slug) can never change: the app role loses UPDATE on it.
-- =====================================================================================

GRANT UPDATE (contact_email, contact_phone) ON public.organizations TO credentialtrack_app;
REVOKE UPDATE (slug) ON public.organizations FROM credentialtrack_app;

-- The Stage 5 guard (0006), unchanged except that the owner/admin rule now also covers the
-- contact fields. (RLS lets a Platform Admin update organizations so it can suspend them;
-- this keeps it out of everything except the status.)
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
  IF (NEW.name IS DISTINCT FROM OLD.name OR NEW.slug IS DISTINCT FROM OLD.slug
      OR NEW.contact_email IS DISTINCT FROM OLD.contact_email
      OR NEW.contact_phone IS DISTINCT FROM OLD.contact_phone)
     AND NOT app.has_org_role(OLD.id, ARRAY['owner', 'admin']::public.member_role[]) THEN
    RAISE EXCEPTION 'Only an owner or admin can change the organization name or URL'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
