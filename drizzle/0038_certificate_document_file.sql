-- =====================================================================================
-- Stage 12.8: evidence packs - read the RECORDED hash and size of a certificate document.
--   why       An evidence pack includes the certificate PDF only after checking the stored bytes
--             against what was recorded when the document was created (SHA-256 and size,
--             drizzle/0031). The app role cannot read public.certificate_documents at all, and
--             app.certificate_download returns only the storage key - so this ONE read-only
--             function is added (approved 2026-12-07). No table, column or policy changes;
--             migrations 0000-0037 are unchanged.
--   access    exactly app.certificate_download_allowed (0031): owner/admin/coordinator - any
--             certificate of the session's organization; the learner - their OWN certificate
--             while it is not revoked and app.learner_can_view_hours allows; assessors - never.
--   returns   ONE row (storage key, sha256, size) when a document exists and the caller may
--             download it; NO rows otherwise (no document, other organization, not allowed - all
--             alike). Never the verification code. Writes nothing (no audit: the evidence pack's
--             own events cover it).
-- =====================================================================================
SET ROLE credentialtrack_rls;

CREATE FUNCTION app.certificate_document_file(p_org_id uuid, p_certificate_id uuid)
  RETURNS TABLE (storage_key text, sha256 text, size_bytes integer)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT d.storage_key, d.sha256, d.size_bytes
          FROM public.certificate_documents d
         WHERE d.organization_id = p_org_id
           AND d.certificate_id = p_certificate_id
           AND app.certificate_download_allowed(p_org_id, p_certificate_id) $$;

REVOKE ALL ON FUNCTION app.certificate_document_file(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.certificate_document_file(uuid, uuid) TO credentialtrack_app;

RESET ROLE;
