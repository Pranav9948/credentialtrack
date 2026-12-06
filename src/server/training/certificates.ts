import "server-only";
import { sql } from "drizzle-orm";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import type { CertificateStatus } from "@/server/db/schema";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  RuleViolationError,
  databaseError,
  fromDatabaseError,
} from "@/server/errors";
import { z } from "zod";
import { conflictFor, dbContext, idParam, type OrgActor } from "./common";

/**
 * Certificates (Stage 11.6). PostgreSQL DECIDES and ISSUES: app.issue_certificate
 * (drizzle/0030) checks the caller, locks the program, enrollment and everything that could
 * reduce eligibility, re-evaluates eligibility with app.evaluate_eligibility in the same
 * transaction, generates the number and the verification code, computes the expiry, stores the
 * snapshot and writes the audit event - atomically.
 *
 * This module only calls the function, maps its result and turns refusals into safe messages.
 * It never calculates eligibility, never generates numbers or codes and never sees the
 * verification code (the app role cannot read that column).
 */

type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];
type Actor = OrgActor & { role: OrgAccess["role"] };

/** What a certificate IS now. "expired" is derived by PostgreSQL (app.certificate_state). */
export const CERTIFICATE_STATES = ["valid", "expired", "revoked"] as const;
export type CertificateState = (typeof CERTIFICATE_STATES)[number];

/** The safe fields app.issue_certificate returns (no verification code). */
export interface IssuedCertificate {
  id: string;
  number: string;
  title: string;
  issuedAt: Date;
  /** null = never expires. */
  expiresAt: Date | null;
}

/** A certificate as shown on a page (no verification code, no snapshot internals). */
export interface CertificateView {
  id: string;
  number: string;
  title: string;
  issuedAt: Date;
  expiresAt: Date | null;
  status: CertificateStatus;
  state: CertificateState;
  revokedAt: Date | null;
  /** Requirements evaluated at issuance (from the immutable snapshot). */
  requirementCount: number;
  /**
   * Stage 11.8: "expiring soon" window (30 | 60 | 90 days; the narrowest that applies) or null
   * (revoked, expired, no expiry, or more than 90 days away). From app.certificate_expiry_window.
   */
  expiryWindow: ExpiryWindow | null;
  /** Stage 11.8: whole 24-hour days until expiry (<= 0 once expired); null = never expires. */
  daysRemaining: number | null;
}

/** Stage 11.8: the "expiring soon" windows, in days. */
export const EXPIRY_WINDOWS = [30, 60, 90] as const;
export type ExpiryWindow = (typeof EXPIRY_WINDOWS)[number];

/** A window value from the database (pure; exported for tests). Anything else -> null. */
export function toExpiryWindow(v: unknown): ExpiryWindow | null {
  const n = v === null || v === undefined ? null : Number(v);
  return (EXPIRY_WINDOWS as readonly (number | null)[]).includes(n) ? (n as ExpiryWindow) : null;
}

/** Whole days from the database (pure). null/invalid -> null. */
export function toDays(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

export const ALREADY_ISSUED = "This enrollment already has a valid certificate.";
const ISSUE_CONFLICTS = {
  certificates_one_valid_key: { field: "_", message: ALREADY_ISSUED },
} as const;

interface IssueRow extends Record<string, unknown> {
  certificate_id: string;
  certificate_number: string;
  certificate_title: string;
  issued_at: Date | string;
  expires_at: Date | string | null;
}

interface ViewRow extends Record<string, unknown> {
  id: string;
  certificate_number: string;
  title: string;
  issued_at: Date | string;
  expires_at: Date | string | null;
  status: CertificateStatus;
  state: string;
  revoked_at: Date | string | null;
  requirement_count: number | string | null;
  expiry_window?: number | string | null;
  days_remaining?: number | string | null;
}

/** A Date, or PostgreSQL's timestamptz text ("2027-12-05 10:00:00+00" - JavaScript cannot parse
 * the short "+00" offset, so it is widened to "+00:00"). */
const date = (v: Date | string): Date => {
  const d = new Date(
    typeof v === "string"
      ? v.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T").replace(/([+-]\d{2})$/, "$1:00")
      : v,
  );
  if (Number.isNaN(d.getTime())) throw new Error("Certificate: invalid date");
  return d;
};
/** Stage 11.10: the same date mapping for the register, detail and learner list. */
export const toCertificateDate = date;

/** Maps the function's rows (pure; exported for tests). No rows -> null (not visible). */
export function toIssuedCertificate(rows: readonly IssueRow[]): IssuedCertificate | null {
  if (rows.length === 0) return null;
  if (rows.length !== 1) throw new Error("Certificate: expected one row");
  const [r] = rows;
  if (!r.certificate_id || !r.certificate_number || !r.certificate_title) {
    throw new Error("Certificate: incomplete row");
  }
  return {
    id: r.certificate_id,
    number: r.certificate_number,
    title: r.certificate_title,
    issuedAt: date(r.issued_at),
    expiresAt: r.expires_at === null ? null : date(r.expires_at),
  };
}

/** Maps one listed certificate (pure; exported for tests). */
export function toCertificateView(r: ViewRow): CertificateView {
  if (!(CERTIFICATE_STATES as readonly string[]).includes(r.state)) {
    throw new Error(`Certificate: unknown state ${r.state}`);
  }
  const count = Number(r.requirement_count ?? 0);
  return {
    id: r.id,
    number: r.certificate_number,
    title: r.title,
    issuedAt: date(r.issued_at),
    expiresAt: r.expires_at === null ? null : date(r.expires_at),
    status: r.status,
    state: r.state as CertificateState,
    revokedAt: r.revoked_at === null ? null : date(r.revoked_at),
    requirementCount: Number.isSafeInteger(count) ? count : 0,
    expiryWindow: toExpiryWindow(r.expiry_window),
    daysRemaining: toDays(r.days_remaining),
  };
}

/**
 * Any failure while issuing -> an AppError whose message is safe to show (pure; exported for
 * tests). Duplicate -> 409 with a clear message; refusals raised by the function (withdrawn, no
 * requirements, not met, not confirmed) -> their mapped message; permission -> 403; anything
 * unexpected -> a generic error (the original stays as `cause` for the server log only).
 */
export function certificateErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const conflict = conflictFor(error, ISSUE_CONFLICTS);
  if (conflict) return conflict;
  const known = fromDatabaseError(error);
  // Any other unique violation (e.g. number/code collisions after every retry): not the user's
  // fault and nothing to explain - a generic "try again".
  if (known && !(known instanceof ConflictError)) return known;
  if (known)
    return new ConflictError("The certificate could not be issued. Please try again.", {
      cause: error,
    });
  return new InternalError(undefined, { cause: error });
}

/**
 * Issue the certificate of one enrollment (app.issue_certificate). The clear 403 first; the
 * database checks the permission again and decides everything else. Runs in a READ COMMITTED
 * transaction (the default) - the function refuses anything else.
 */
export async function issueCertificate(
  actor: Actor,
  enrollmentId: string,
): Promise<IssuedCertificate> {
  if (!hasPermission(actor.role, "certificates:issue")) {
    throw new ForbiddenError("Only coordinators, admins and owners can issue certificates.");
  }
  if (!idParam.safeParse(enrollmentId).success) throw new NotFoundError("Enrollment not found.");
  let issued: IssuedCertificate | null;
  try {
    issued = await withDbContext(dbContext(actor), async (tx) => {
      const result = await tx.execute<IssueRow>(
        sql`SELECT * FROM app.issue_certificate(${actor.org.id}::uuid, ${enrollmentId}::uuid)`,
      );
      return toIssuedCertificate(result.rows);
    });
  } catch (error) {
    throw certificateErrorFor(error);
  }
  if (!issued) throw new NotFoundError("Enrollment not found.");
  return issued;
}

async function loadCertificates(tx: Tx, orgId: string, enrollmentId: string) {
  // Explicit columns: the app role may not read verification_code or revocation_reason.
  const result = await tx.execute<ViewRow>(
    sql`SELECT c.id, c.certificate_number, c.title, c.issued_at, c.expires_at, c.status,
               app.certificate_state(c.status, c.expires_at) AS state, c.revoked_at,
               jsonb_array_length(c.requirements_snapshot -> 'requirements') AS requirement_count,
               app.certificate_expiry_window(c.status, c.expires_at) AS expiry_window,
               app.certificate_days_remaining(c.expires_at) AS days_remaining
          FROM public.certificates c
         WHERE c.organization_id = ${orgId}::uuid AND c.enrollment_id = ${enrollmentId}::uuid
         ORDER BY c.issued_at DESC, c.id`,
  );
  return result.rows.map(toCertificateView);
}

/** Staff (enrollments:view): every certificate of an enrollment, newest first (RLS). */
export async function listEnrollmentCertificates(
  actor: Actor,
  enrollmentId: string,
): Promise<CertificateView[]> {
  if (!hasPermission(actor.role, "enrollments:view")) {
    throw new ForbiddenError("You do not have permission to view enrollments.");
  }
  if (!idParam.safeParse(enrollmentId).success) return [];
  return withDbContext(dbContext(actor), (tx) => loadCertificates(tx, actor.org.id, enrollmentId));
}

/**
 * A learner (records:view-own): their certificates for one of their own enrollments. RLS lets
 * a learner read only their own enrollment's certificates (while app.learner_can_view_hours
 * allows); anything else simply returns nothing.
 */
export async function listMyCertificates(
  actor: Actor,
  enrollmentId: string,
): Promise<CertificateView[]> {
  if (!hasPermission(actor.role, "records:view-own")) return [];
  if (!idParam.safeParse(enrollmentId).success) return [];
  return withDbContext(dbContext(actor), (tx) => loadCertificates(tx, actor.org.id, enrollmentId));
}

// ---------------------------------------------------------------- Stage 11.9: revocation

/**
 * A revocation reason: trimmed, 5-500 characters, one line, no control characters. The SAME
 * rule is enforced by app.revoke_certificate and the certificates_revocation_reason_format
 * constraint (drizzle/0033); this schema only gives the form a clear message first.
 */
export const REVOCATION_REASON_MIN = 5;
export const REVOCATION_REASON_MAX = 500;
const REASON_LENGTH = `Please give a reason of ${REVOCATION_REASON_MIN} to ${REVOCATION_REASON_MAX} characters.`;
export const revocationReasonSchema = z
  .string({ message: "Please give a reason." })
  .trim()
  .min(REVOCATION_REASON_MIN, { message: REASON_LENGTH })
  .max(REVOCATION_REASON_MAX, { message: REASON_LENGTH })
  .refine((v) => !/\p{Cc}/u.test(v), { message: "The reason must be a single line of text." });

export const ALREADY_REVOKED = "This certificate has already been revoked.";

export interface RevokedCertificate {
  id: string;
  number: string;
  revokedAt: Date;
}

/** Staff view of a revocation (owner/admin/coordinator only): who, when and why. */
export interface CertificateRevocation {
  revokedAt: Date;
  revokedByName: string | null;
  reason: string;
}

/**
 * Any failure while revoking -> a safe AppError (pure; exported for tests). "Already revoked"
 * -> 409; invalid reason -> its safe message; permission -> 403; anything else generic.
 */
export function revocationErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (databaseError(error)?.rawMessage === "This certificate has already been revoked") {
    return new ConflictError(ALREADY_REVOKED, { cause: error });
  }
  return fromDatabaseError(error) ?? new InternalError(undefined, { cause: error });
}

interface RevokeRow extends Record<string, unknown> {
  certificate_id: string;
  certificate_number: string;
  revoked_at: Date | string;
}

interface RevocationRow extends Record<string, unknown> {
  certificate_id: string;
  revoked_at: Date | string;
  revoked_by_name: string | null;
  revocation_reason: string;
}

/**
 * Revoke a certificate (app.revoke_certificate): permanently, with a reason. The clear 403
 * first; the database checks the role, the organization, the reason and the lifecycle again,
 * locks the certificate, stamps who/when and writes certificate.revoked - atomically.
 */
export async function revokeCertificate(
  actor: Actor,
  certificateId: string,
  reason: string,
): Promise<RevokedCertificate> {
  if (!hasPermission(actor.role, "certificates:issue")) {
    throw new ForbiddenError("Only coordinators, admins and owners can revoke certificates.");
  }
  if (!idParam.safeParse(certificateId).success) throw new NotFoundError("Certificate not found.");
  const parsed = revocationReasonSchema.safeParse(reason);
  if (!parsed.success) {
    throw new RuleViolationError(parsed.error.issues[0]?.message ?? "Please give a reason.");
  }
  let rows: RevokeRow[];
  try {
    rows = await withDbContext(dbContext(actor), async (tx) => {
      const result = await tx.execute<RevokeRow>(
        sql`SELECT * FROM app.revoke_certificate(${actor.org.id}::uuid, ${certificateId}::uuid,
              ${parsed.data})`,
      );
      return result.rows;
    });
  } catch (error) {
    throw revocationErrorFor(error);
  }
  const [r] = rows;
  if (!r) throw new NotFoundError("Certificate not found.");
  return { id: r.certificate_id, number: r.certificate_number, revokedAt: date(r.revoked_at) };
}

/**
 * The revocation details (who, when, why) of an enrollment's revoked certificates, by
 * certificate id. Owner/admin/coordinator only; everyone else gets an empty map (the reason is
 * private - app.certificate_revocations returns nothing to them either).
 */
export async function listCertificateRevocations(
  actor: Actor,
  enrollmentId: string,
): Promise<Map<string, CertificateRevocation>> {
  if (!hasPermission(actor.role, "certificates:issue")) return new Map();
  if (!idParam.safeParse(enrollmentId).success) return new Map();
  const rows = await withDbContext(dbContext(actor), async (tx) => {
    const result = await tx.execute<RevocationRow>(
      sql`SELECT * FROM app.certificate_revocations(${actor.org.id}::uuid, ${enrollmentId}::uuid)`,
    );
    return result.rows;
  });
  return new Map(
    rows.map((r) => [
      r.certificate_id,
      {
        revokedAt: date(r.revoked_at),
        revokedByName: r.revoked_by_name,
        reason: r.revocation_reason,
      },
    ]),
  );
}
