import "server-only";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { env } from "@/lib/env";
import { withDbContext } from "@/server/db/context";
import { auditEvents, type MemberRole } from "@/server/db/schema";
import { InternalError, UnavailableError } from "@/server/errors";
import { createRateLimiter } from "@/server/rate-limit";
import { getFileStorage } from "@/server/storage/config";
import type { DownloadLink, FileStorage } from "@/server/storage/file-storage";
import { isStorageKey } from "@/server/storage/keys";
import { MAX_CERTIFICATE_PDF_BYTES, renderCertificatePdf } from "./certificate-pdf";
import { dbContext, idParam, type OrgActor } from "./common";

/**
 * Downloading a certificate PDF (Stage 11.7). Checked again on EVERY download - a link handed
 * out earlier is never proof of access now. PostgreSQL decides (drizzle/0031):
 *
 *   1. app.certificate_download(org, certificate) returns a row only if the caller may download
 *      it: owner/admin/coordinator - any certificate of the organization (valid, expired or
 *      revoked); the learner - their OWN certificate unless revoked; assessors - never
 *   2. FIRST download: the PDF is generated here (certificate-pdf.ts), recorded with
 *      app.record_certificate_document (which re-checks access, generates the storage key and
 *      writes certificate.document_created) and stored through the Stage 9 storage layer in the
 *      same transaction. If storing fails, nothing is recorded. Two simultaneous first downloads:
 *      the second waits for the first, then reuses its document.
 *      LATER downloads reuse the stored document (never regenerated, never changed).
 *   3. a 5-minute download link (local signed token / CloudFront signed URL)
 *
 * Every outcome is audited in the caller's organization in the same transaction
 * (certificate.downloaded / certificate.download_denied) - never the link, the storage key or
 * the verification code. A refusal looks the same whether the certificate does not exist,
 * belongs to another organization or may not be downloaded by the caller ("not found").
 */
export type DownloadResult = { ok: true; link: DownloadLink } | { ok: false };

/** Burst limit per user (PDF generation costs CPU): 30 downloads per 10 minutes. */
export const CERTIFICATE_DOWNLOAD_LIMIT = { max: 30, windowMs: 10 * 60_000 };
export const certificateDownloadLimiter = createRateLimiter(CERTIFICATE_DOWNLOAD_LIMIT);

interface DownloadRow extends Record<string, unknown> {
  certificate_number: string;
  certificate_title: string;
  holder_name: string;
  organization_name: string;
  issued_at: Date | string;
  expires_at: Date | string | null;
  state: string;
  storage_key: string | null;
  verification_code: string | null;
}

interface RecordRow extends Record<string, unknown> {
  storage_key: string;
  created: boolean;
}

/** A Date, or PostgreSQL's timestamptz text (the short "+00" offset widened to "+00:00"). */
const date = (v: Date | string): Date => {
  const d = new Date(
    typeof v === "string"
      ? v.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T").replace(/([+-]\d{2})$/, "$1:00")
      : v,
  );
  if (Number.isNaN(d.getTime())) throw new Error("Certificate: invalid date");
  return d;
};

/** The public verification link printed in the PDF. Pure; exported for tests. */
export function verificationUrl(code: string, appUrl: string = env.NEXT_PUBLIC_APP_URL): string {
  return `${appUrl.replace(/\/+$/, "")}/verify/${encodeURIComponent(code)}`;
}

/** The download's file name: the certificate number (safe characters only). Pure. */
export function certificateFileName(number: string): string {
  return `certificate-${number.replace(/[^A-Za-z0-9-]/g, "")}.pdf`;
}

/** The database transaction of a request (the caller's context). */
type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

export interface EnsuredCertificateDocument {
  row: DownloadRow;
  /** The document's storage key ("files" area) - internal, never shown. */
  key: string;
  /** true: generated and stored now (first download). */
  generated: boolean;
}

/**
 * The FIRST-DOWNLOAD generation path (steps 1-2 above), shared by certificate downloads and
 * evidence packs (Stage 12.8) - there is no second implementation. Inside the caller's
 * transaction: if the caller may download the certificate, returns its document's key, generating,
 * recording (certificate.document_created, by the database) and storing the PDF first when there
 * is none yet. null: the caller may not download it (or it does not exist) - nothing changed.
 */
export async function ensureCertificateDocument(
  tx: Tx,
  actor: OrgActor,
  certificateId: string,
  storage: FileStorage,
): Promise<EnsuredCertificateDocument | null> {
  const found = await tx.execute<DownloadRow>(
    sql`SELECT * FROM app.certificate_download(${actor.org.id}::uuid, ${certificateId}::uuid)`,
  );
  const row = found.rows[0];
  if (!row) return null;

  let key = row.storage_key;
  let generated = false;
  if (key === null) {
    if (!row.verification_code) throw new InternalError("Certificate: missing details");
    const pdf = await renderCertificatePdf({
      number: row.certificate_number,
      title: row.certificate_title,
      holderName: row.holder_name,
      organizationName: row.organization_name,
      issuedAt: date(row.issued_at),
      expiresAt: row.expires_at === null ? null : date(row.expires_at),
      verificationCode: row.verification_code,
      verificationUrl: verificationUrl(row.verification_code),
    });
    if (pdf.length === 0 || pdf.length > MAX_CERTIFICATE_PDF_BYTES) {
      throw new InternalError("Certificate: document size out of range");
    }
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const recorded = await tx.execute<RecordRow>(
      sql`SELECT * FROM app.record_certificate_document(${actor.org.id}::uuid,
            ${certificateId}::uuid, ${sha256}, ${pdf.length}::integer)`,
    );
    const record = recorded.rows[0];
    if (!record) return null;
    key = record.storage_key;
    if (!isStorageKey(key)) throw new InternalError("Certificate: invalid document");
    if (record.created) {
      // Inside the transaction: if this fails, the document is not recorded.
      await storage.put("files", key, pdf, { contentType: "application/pdf" });
      generated = true;
    }
  }
  if (!isStorageKey(key)) throw new InternalError("Certificate: invalid document");
  return { row, key, generated };
}

export async function downloadCertificate(
  actor: OrgActor & { role: MemberRole },
  certificateId: string,
  storageOverride?: FileStorage | null,
): Promise<DownloadResult> {
  const storage = storageOverride === undefined ? getFileStorage() : storageOverride;
  if (!storage) throw new UnavailableError("Certificate downloads are not available right now.");
  if (!idParam.safeParse(certificateId).success) return { ok: false };

  return withDbContext(dbContext(actor), async (tx) => {
    const deny = async (): Promise<DownloadResult> => {
      await tx.insert(auditEvents).values({
        organizationId: actor.org.id,
        actorUserId: actor.user.id,
        action: "certificate.download_denied",
        targetType: "certificate",
        targetId: certificateId,
        details: { outcome: "not-available", role: actor.role },
      });
      return { ok: false };
    };

    const ensured = await ensureCertificateDocument(tx, actor, certificateId, storage);
    if (!ensured) return deny();
    const { row, key, generated } = ensured;

    const link = await storage.createDownloadLink({
      key,
      fileName: certificateFileName(row.certificate_number),
      contentType: "application/pdf",
      disposition: "attachment",
    });
    await tx.insert(auditEvents).values({
      organizationId: actor.org.id,
      actorUserId: actor.user.id,
      action: "certificate.downloaded",
      targetType: "certificate",
      targetId: certificateId,
      details: {
        outcome: "granted",
        role: actor.role,
        certificateNumber: row.certificate_number,
        state: row.state,
        generated,
      },
    });
    return { ok: true, link };
  });
}
