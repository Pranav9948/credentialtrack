ALTER TABLE "report_exports" DROP CONSTRAINT "report_exports_file";--> statement-breakpoint
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_file" CHECK (("report_exports"."row_count" IS NULL OR "report_exports"."row_count" BETWEEN 0 AND 100000)
       AND ("report_exports"."size_bytes" IS NULL OR "report_exports"."size_bytes" BETWEEN 1 AND CASE WHEN "report_exports"."format" = 'pdf' THEN 10485760 ELSE 26214400 END)
       AND ("report_exports"."sha256" IS NULL OR "report_exports"."sha256" ~ '^[0-9a-f]{64}$')
       AND ("report_exports"."storage_key" IS NULL
            OR ("report_exports"."storage_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
                AND split_part("report_exports"."storage_key", '/', 1) = "report_exports"."organization_id"::text)));--> statement-breakpoint
-- =====================================================================================
-- Stage 12.7 prerequisite (approved 2026-12-07, Stage 12.6 deviation D12): the database enforces
-- the design's file-size limit PER FORMAT (design §10), not only one 25 MiB ceiling:
--   pdf  <= 10 MiB (10,485,760 bytes)      csv, zip <= 25 MiB (26,214,400 bytes)
-- ("MiB" = 1024 x 1024 bytes, as everywhere in the project, src/lib/file-rules.ts.)
--
--   1. the table CHECK report_exports_file (above, generated from the schema) - every role;
--   2. app.complete_report_export (below) refuses a PDF over 10 MiB with 22023 BEFORE anything
--      is recorded or a storage key is handed out, so an oversized PDF is never stored and never
--      ready. The worker treats 22023 as the final failure "internal"; the trusted worker checks
--      the same limit first and fails such a file as "too_large".
-- The function is replaced with CREATE OR REPLACE AS ITS OWNER credentialtrack_rls (SET ROLE, as in
-- 0030-0036): owner, SECURITY DEFINER, search_path and
-- grants stay as 0036 set them. Its body is 0036's, with only the per-format size check added.
-- Migrations 0000-0036 are unchanged. No data changes (no PDF export existed before 12.7).
-- =====================================================================================
-- Record the built file for the CURRENT claim (unexpired lease). Returns ONE row:
--   ready + the storage key: the caller must store the file under that key NOW, in this same
--          transaction (if storing fails, roll back: nothing is recorded);
--   failed + no key: the organization's 500 MB would be exceeded (storage_limit) - store nothing.
-- NO rows when the claim is not current (taken over, lease expired, already completed or
-- failed): the caller must discard its file. Raises 22023 for impossible values
-- (0037: including a size above the limit of the export's format - PDF 10 MiB).
SET ROLE credentialtrack_rls;

CREATE OR REPLACE FUNCTION app.complete_report_export(p_export_id uuid, p_claim_token uuid,
                                           p_row_count integer, p_size_bytes integer,
                                           p_sha256 text)
  RETURNS TABLE (status public.report_export_status, storage_key text, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
#variable_conflict use_column
DECLARE
  v_org uuid;
  v record;
  v_key text;
  v_expires timestamptz;
BEGIN
  IF p_row_count IS NULL OR p_row_count < 0 OR p_row_count > 100000
     OR p_size_bytes IS NULL OR p_size_bytes < 1 OR p_size_bytes > 26214400
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid export file details' USING ERRCODE = '22023';
  END IF;
  SELECT r.organization_id INTO v_org
    FROM public.report_exports r
   WHERE r.id = p_export_id AND r.status = 'running' AND r.claim_token = p_claim_token
     AND r.claimed_at > now() - interval '10 minutes';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- The organization lock first (same order as requests), then the row (re-checked).
  PERFORM app.lock_report_exports(v_org);
  SELECT r.id, r.organization_id, r.requested_by_user_id, r.report_type, r.format INTO v
    FROM public.report_exports r
   WHERE r.id = p_export_id AND r.status = 'running' AND r.claim_token = p_claim_token
     AND r.claimed_at > now() - interval '10 minutes'
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- 0037: the size limit of THIS export's format (PDF 10 MiB). Nothing recorded, no key.
  IF v.format = 'pdf' AND p_size_bytes > 10485760 THEN
    RAISE EXCEPTION 'Invalid export file details' USING ERRCODE = '22023';
  END IF;

  IF app.report_export_storage_used(v.organization_id) + p_size_bytes > 524288000 THEN
    PERFORM app.report_export_mark_failed(v.id, 'storage_limit');
    RETURN QUERY SELECT 'failed'::public.report_export_status, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_key := v.organization_id::text || '/' || gen_random_uuid()::text;
  UPDATE public.report_exports r
     SET status = 'ready', storage_key = v_key, row_count = p_row_count,
         size_bytes = p_size_bytes, sha256 = p_sha256, completed_at = now(),
         expires_at = now() + interval '7 days', claim_token = NULL
   WHERE r.id = v.id
  RETURNING r.expires_at INTO v_expires;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (v.organization_id, v.requested_by_user_id, 'report.export_completed', 'report_export',
          v.id::text, jsonb_build_object('report', v.report_type, 'format', v.format,
                                         'rows', p_row_count, 'bytes', p_size_bytes));
  RETURN QUERY SELECT 'ready'::public.report_export_status, v_key, v_expires;
END $$;

RESET ROLE;
