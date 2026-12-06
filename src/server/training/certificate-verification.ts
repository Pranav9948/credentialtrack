import "server-only";
import { sql } from "drizzle-orm";
import { withDbContext } from "@/server/db/context";
import { createRateLimiter } from "@/server/rate-limit";
import { CERTIFICATE_STATES, type CertificateState } from "./certificates";

/**
 * Public certificate verification (Stage 11.7). Anyone with a certificate's verification code
 * (printed in its PDF, 96 random bits) can check its CURRENT state. PostgreSQL answers
 * (app.verify_certificate, drizzle/0031) with the minimum details only: state, number, title,
 * holder's name, issuing organization and the issue/expiry/revocation dates. Never ids, emails,
 * requirement details or the revocation reason. A malformed or unknown code gets the same "not
 * found" answer.
 *
 * Abuse protection: a per-client-address burst limit (verificationLimiter). Guessing is not
 * practical anyway (2^96 codes). The code is never logged or audited.
 */
export interface PublicVerification {
  state: CertificateState;
  number: string;
  title: string;
  holderName: string;
  organizationName: string;
  issuedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

/** 30 checks per 10 minutes per client address. */
export const VERIFICATION_LIMIT = { max: 30, windowMs: 10 * 60_000 };
export const verificationLimiter = createRateLimiter(VERIFICATION_LIMIT);

/**
 * The canonical code ("XXXX-XXXX-XXXX-XXXX-XXXX-XXXX", upper-case hex) from what a person typed
 * (any case, with or without dashes/spaces) - or null if it cannot be a code. Pure; exported
 * for tests. (The database normalizes again.)
 */
export function normalizeVerificationCode(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 64) return null;
  const hex = input.replace(/[\s-]/g, "").toUpperCase();
  if (!/^[0-9A-F]{24}$/.test(hex)) return null;
  return hex.match(/.{4}/g)!.join("-");
}

interface VerifyRow extends Record<string, unknown> {
  state: string;
  certificate_number: string;
  certificate_title: string;
  holder_name: string;
  organization_name: string;
  issued_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
}

const date = (v: Date | string): Date => {
  const d = new Date(
    typeof v === "string"
      ? v.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T").replace(/([+-]\d{2})$/, "$1:00")
      : v,
  );
  if (Number.isNaN(d.getTime())) throw new Error("Certificate: invalid date");
  return d;
};

/** Maps the function's rows (pure; exported for tests). No rows -> null. */
export function toPublicVerification(rows: readonly VerifyRow[]): PublicVerification | null {
  if (rows.length === 0) return null;
  if (rows.length !== 1) throw new Error("Certificate: expected one row");
  const [r] = rows;
  if (!(CERTIFICATE_STATES as readonly string[]).includes(r.state)) {
    throw new Error("Certificate: unknown state");
  }
  return {
    state: r.state as CertificateState,
    number: r.certificate_number,
    title: r.certificate_title,
    holderName: r.holder_name,
    organizationName: r.organization_name,
    issuedAt: date(r.issued_at),
    expiresAt: r.expires_at === null ? null : date(r.expires_at),
    revokedAt: r.revoked_at === null ? null : date(r.revoked_at),
  };
}

/** Looks a code up. null = no such certificate (or not a code). No session needed. */
export async function verifyCertificate(code: string): Promise<PublicVerification | null> {
  const normalized = normalizeVerificationCode(code);
  if (!normalized) return null;
  return withDbContext(
    {},
    async (tx) => {
      const result = await tx.execute<VerifyRow>(
        sql`SELECT * FROM app.verify_certificate(${normalized})`,
      );
      return toPublicVerification(result.rows);
    },
    { accessMode: "read only" },
  );
}
