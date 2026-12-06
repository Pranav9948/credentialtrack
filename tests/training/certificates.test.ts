import { describe, expect, it } from "vitest";
import {
  CERTIFICATE_STATE_LABELS,
  expiryText,
  issueOption,
} from "@/app/org/[slug]/_training/certificate-format";
import {
  ALREADY_ISSUED,
  certificateErrorFor,
  issueCertificate,
  toCertificateView,
  toIssuedCertificate,
} from "@/server/training/certificates";
import type { Eligibility } from "@/server/training/eligibility";
import { NotFoundError } from "@/server/errors";

/**
 * Stage 11.6: the application side of certificates - mapping the database rows, turning
 * refusals into safe messages, the permission pre-check and the wording. No database
 * (tests/db/certificates.test.ts covers issuance itself).
 */

const pgError = (code: string, message: string, constraint?: string) =>
  Object.assign(new Error(message), { code, constraint, severity: "ERROR" });
/** Drizzle wraps driver errors (`cause`). */
const wrapped = (cause: Error) => Object.assign(new Error("Failed query: SELECT ..."), { cause });

describe("toIssuedCertificate (app.issue_certificate rows)", () => {
  const row = {
    certificate_id: "c1",
    certificate_number: "CT-2026-7KQ4-M2XD",
    certificate_title: "Certificate of Completion",
    issued_at: new Date("2026-12-05T10:00:00Z"),
    expires_at: "2027-12-05 10:00:00+00", // PostgreSQL's text format
  };

  it("maps the safe fields (dates from Date or text); no code is ever present", () => {
    const c = toIssuedCertificate([row]);
    expect(c).toEqual({
      id: "c1",
      number: "CT-2026-7KQ4-M2XD",
      title: "Certificate of Completion",
      issuedAt: new Date("2026-12-05T10:00:00Z"),
      expiresAt: new Date("2027-12-05T10:00:00Z"),
    });
    expect(Object.keys(c!)).not.toContain("verificationCode");
    expect(toIssuedCertificate([{ ...row, expires_at: null }])?.expiresAt).toBeNull();
  });

  it("no rows = not visible; anything malformed is refused", () => {
    expect(toIssuedCertificate([])).toBeNull();
    expect(() => toIssuedCertificate([row, row])).toThrow();
    expect(() => toIssuedCertificate([{ ...row, certificate_number: "" }])).toThrow();
    expect(() => toIssuedCertificate([{ ...row, issued_at: "not a date" }])).toThrow();
  });
});

describe("toCertificateView (listed certificates)", () => {
  const row = {
    id: "c1",
    certificate_number: "CT-2026-7KQ4-M2XD",
    title: "Certificate of Completion",
    issued_at: "2026-01-31T10:00:00Z",
    expires_at: "2026-02-28T10:00:00Z",
    status: "valid" as const,
    state: "expired",
    revoked_at: null,
    requirement_count: "3",
  };

  it("keeps the database's derived state and counts the snapshot's requirements", () => {
    expect(toCertificateView(row)).toMatchObject({
      number: "CT-2026-7KQ4-M2XD",
      status: "valid",
      state: "expired",
      requirementCount: 3,
      expiresAt: new Date("2026-02-28T10:00:00Z"),
      revokedAt: null,
    });
    expect(() => toCertificateView({ ...row, state: "pending" })).toThrow();
  });
});

describe("certificateErrorFor (safe messages)", () => {
  it("duplicate: a clear conflict (the function's check and the unique index alike)", () => {
    const e = certificateErrorFor(
      wrapped(
        pgError(
          "23505",
          "This enrollment already has a valid certificate",
          "certificates_one_valid_key",
        ),
      ),
    );
    expect(e).toMatchObject({ code: "CONFLICT", status: 409, message: ALREADY_ISSUED });
  });

  it("eligibility refusals: the mapped message, never raw database text", () => {
    expect(certificateErrorFor(pgError("23514", "Not all requirements are met"))).toMatchObject({
      code: "RULE_VIOLATION",
      message: "Not all requirements are met yet, so no certificate can be issued.",
    });
    expect(
      certificateErrorFor(pgError("23514", "Withdrawn enrollments cannot receive a certificate"))
        .message,
    ).toBe("This enrollment was withdrawn, so no certificate can be issued.");
    expect(
      certificateErrorFor(
        pgError("23514", "This program has no requirements, so no certificate can be issued"),
      ).message,
    ).toBe("This program has no requirements yet, so no certificate can be issued.");
    expect(
      certificateErrorFor(pgError("23514", "Eligibility could not be confirmed")).message,
    ).toBe("Eligibility could not be confirmed, so no certificate was issued. Please try again.");
    // An unknown rule message is not shown.
    expect(
      certificateErrorFor(pgError("23514", 'new row violates check constraint "x" SQL')).message,
    ).toBe("That change is not allowed.");
  });

  it("permission errors: forbidden, without the database's wording", () => {
    const e = certificateErrorFor(
      pgError("42501", "Only coordinators, admins and owners can issue certificates"),
    );
    expect(e).toMatchObject({ code: "FORBIDDEN", status: 403 });
    expect(e.message).toBe("You do not have permission to make that change.");
  });

  it("unexpected errors: generic, the original kept only as the cause", () => {
    const boom = new Error("connection reset: host=db.internal password=hunter2");
    const e = certificateErrorFor(boom);
    expect(e).toMatchObject({
      code: "INTERNAL",
      message: "Something went wrong. Please try again.",
    });
    expect(e.message).not.toContain("hunter2");
    expect(e.cause).toBe(boom);
    // Not a READ COMMITTED transaction (0A000) is not the user's fault either.
    expect(
      certificateErrorFor(
        pgError("0A000", "Certificates must be issued in a read committed transaction"),
      ).code,
    ).toBe("INTERNAL");
    // Number/code collisions after every retry: a generic "try again" conflict.
    expect(
      certificateErrorFor(pgError("23505", "duplicate key", "certificates_number_key")),
    ).toMatchObject({
      code: "CONFLICT",
      message: "The certificate could not be issued. Please try again.",
    });
    // Already-safe application errors pass through unchanged.
    const nf = new NotFoundError("Enrollment not found.");
    expect(certificateErrorFor(nf)).toBe(nf);
  });
});

describe("issueCertificate (permission pre-check, before any database call)", () => {
  const actor = (role: "learner" | "assessor" | "coordinator") => ({
    user: { id: "00000000-0000-4000-8000-000000000001" },
    org: { id: "00000000-0000-4000-8000-000000000002" },
    role,
  });

  it("learners and assessors: forbidden; a bad id: not found", async () => {
    await expect(issueCertificate(actor("learner"), "x")).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Only coordinators, admins and owners can issue certificates.",
    });
    await expect(issueCertificate(actor("assessor"), "x")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(issueCertificate(actor("coordinator"), "not-a-uuid")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("wording and the Issue button", () => {
  const eligibility = (eligible: boolean, consistent = true): Eligibility => ({
    evaluation: {
      enrollmentId: "e1",
      status: "active",
      eligible,
      reason: eligible ? "eligible" : "requirements_not_met",
      items: [],
    },
    consistent,
    problems: consistent ? [] : ["x"],
  });

  it("expiry text and state labels", () => {
    expect(expiryText({ expiresAt: null, state: "valid" })).toBe("Never expires");
    expect(expiryText({ expiresAt: new Date("2027-06-30T12:00:00Z"), state: "valid" })).toBe(
      "Expires 2027-06-30",
    );
    expect(expiryText({ expiresAt: new Date("2026-01-31T12:00:00Z"), state: "expired" })).toBe(
      "Expired 2026-01-31",
    );
    expect(CERTIFICATE_STATE_LABELS).toEqual({
      valid: "Valid",
      expired: "Expired",
      revoked: "Revoked",
    });
  });

  it("shown only to issuers, for a confirmed eligible enrollment without a valid certificate", () => {
    expect(issueOption(true, eligibility(true), [])).toEqual({ show: true, note: "" });
    expect(issueOption(false, eligibility(true), [])).toEqual({ show: false, note: "" });
    expect(issueOption(true, eligibility(true), [{ status: "valid" }])).toEqual({
      show: false,
      note: "This enrollment already has a valid certificate.",
    });
    // A revoked certificate does not block a new one.
    expect(issueOption(true, eligibility(true), [{ status: "revoked" }]).show).toBe(true);
    expect(issueOption(true, eligibility(false), []).show).toBe(false);
    expect(issueOption(true, eligibility(true, false), []).note).toMatch(/could not be confirmed/);
    expect(issueOption(true, null, []).show).toBe(false);
  });
});
