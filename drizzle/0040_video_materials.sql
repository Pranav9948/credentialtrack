ALTER TABLE "materials" DROP CONSTRAINT "materials_mime_type";--> statement-breakpoint
ALTER TABLE "materials" DROP CONSTRAINT "materials_size";--> statement-breakpoint
ALTER TABLE "materials" ADD CONSTRAINT "materials_mime_type" CHECK ("materials"."mime_type" IN ('application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'image/png', 'image/jpeg', 'video/mp4'));--> statement-breakpoint
ALTER TABLE "materials" ADD CONSTRAINT "materials_size" CHECK ("materials"."size_bytes" >= 1 AND "materials"."size_bytes" <= CASE WHEN "materials"."mime_type" IN ('image/png', 'image/jpeg') THEN 10485760 WHEN "materials"."mime_type" IN ('video/mp4') THEN 209715200 ELSE 26214400 END);--> statement-breakpoint
-- Video course materials (MP4, up to 200 MiB each) need more room: raise the
-- storage quota per organization from 2 GiB to 20 GiB (20 * 1024^3 bytes).
-- The function keeps its owner (the RLS helper role), exactly as in 0018.
SET ROLE credentialtrack_rls;
CREATE OR REPLACE FUNCTION app.material_quota_bytes() RETURNS bigint
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
  AS $$ SELECT 21474836480::bigint $$;
RESET ROLE;
