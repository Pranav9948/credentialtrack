import { describe, expect, it } from "vitest";
import { verificationExpiryLabel } from "@/app/org/[slug]/_training/certificate-format";
import {
  ALREADY_REVOKED,
  REVOCATION_REASON_MAX,
  REVOCATION_REASON_MIN,
  revocationErrorFor,
  revocationReasonSchema,
  revokeCertificate,
} from "@/server/training/certificates";
import { NotFoundError } from "@/server/errors";

/**
 * Stage 11.9: the application side of revocation - the reason rule, turning database refusals
 * into safe messages, the permission pre-check and the public wording. No database
 * (tests/db/certificate-revocation.test.ts covers revocation itself).
 */

const pgError = (code: string, message: string, constraint?: string) =>
  Object.assign(new Error(message), { code, constraint, severity: "ERROR" });
/** Drizzle wraps driver errors (`cause`). */
const wrapped = (cause: Error) => Object.assign(new Error("Failed query: SELECT ..."), { cause });

describe("revocationReasonSchema (the same rule as the database)", () => {
  it("limits are 5 and 500", () => {
    expect([REVOCATION_REASON_MIN, REVOCATION_REASON_MAX]).toEqual([5, 500]);
  });

  it("accepts and trims a normal one-line reason", () => {
    expect(revocationReasonSchema.parse("  Issued to the wrong learner  ")).toBe(
      "Issued to the wrong learner",
    );
    expect(revocationReasonSchema.parse("abcde")).toBe("abcde");
    expect(revocationReasonSchema.parse("é".repeat(500))).toBe("é".repeat(500));
  });

  it.each([
    ["", "Please give a reason of 5 to 500 characters."],
    ["     ", "Please give a reason of 5 to 500 characters."],
    ["abcd", "Please give a reason of 5 to 500 characters."],
    ["  abcd \n", "Please give a reason of 5 to 500 characters."],
    ["x".repeat(501), "Please give a reason of 5 to 500 characters."],
    ["two\nlines here", "The reason must be a single line of text."],
    ["carriage\rreturn", "The reason must be a single line of text."],
    ["tab\tinside", "The reason must be a single line of text."],
    [`nul${String.fromCharCode(0)}inside`, "The reason must be a single line of text."],
    [`del${String.fromCharCode(127)}inside`, "The reason must be a single line of text."],
  ])("refuses %j", (input, message) => {
    const r = revocationReasonSchema.safeParse(input);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe(message);
  });

  it("refuses non-strings", () => {
    for (const v of [undefined, null, 42, {}]) {
      expect(revocationReasonSchema.safeParse(v).success).toBe(false);
    }
  });
});

describe("revocationErrorFor (database refusal -> safe message)", () => {
  it("already revoked -> 409 Conflict (also when wrapped by the driver)", () => {
    for (const e of [
      pgError("23514", "This certificate has already been revoked"),
      wrapped(pgError("23514", "This certificate has already been revoked")),
    ]) {
      const mapped = revocationErrorFor(e);
      expect(mapped).toMatchObject({ code: "CONFLICT", status: 409, message: ALREADY_REVOKED });
    }
  });

  it("invalid reasons -> their safe messages", () => {
    expect(
      revocationErrorFor(pgError("23514", "A revocation reason must be 5 to 500 characters")),
    ).toMatchObject({
      code: "RULE_VIOLATION",
      message: "Please give a reason of 5 to 500 characters.",
    });
    expect(
      revocationErrorFor(
        pgError("23514", "A revocation reason cannot contain line breaks or control characters"),
      ),
    ).toMatchObject({
      code: "RULE_VIOLATION",
      message: "The reason must be a single line of text.",
    });
  });

  it("the role refusal -> 403", () => {
    expect(
      revocationErrorFor(
        pgError("42501", "Only coordinators, admins and owners can revoke certificates"),
      ),
    ).toMatchObject({ code: "FORBIDDEN", status: 403 });
  });

  it("anything else -> generic, never the raw database text", () => {
    const mapped = revocationErrorFor(pgError("XX000", "secret internal detail"));
    expect(mapped.code).toBe("INTERNAL");
    expect(mapped.message).not.toContain("secret");
    expect(revocationErrorFor(new Error("boom")).code).toBe("INTERNAL");
  });

  it("an AppError passes through unchanged", () => {
    const e = new NotFoundError("Certificate not found.");
    expect(revocationErrorFor(e)).toBe(e);
  });
});

describe("revokeCertificate pre-checks (no database reached)", () => {
  const actor = (role: "assessor" | "learner" | "coordinator") => ({
    user: { id: "00000000-0000-4000-8000-000000000001" },
    org: { id: "00000000-0000-4000-8000-000000000002" },
    role,
  });
  const id = "00000000-0000-4000-8000-000000000003";

  it.each(["assessor", "learner"] as const)("%s -> 403 with a clear message", async (role) => {
    await expect(revokeCertificate(actor(role), id, "A valid reason")).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Only coordinators, admins and owners can revoke certificates.",
    });
  });

  it("a malformed id -> 404; an invalid reason -> the rule message", async () => {
    await expect(
      revokeCertificate(actor("coordinator"), "not-a-uuid", "A valid reason"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(revokeCertificate(actor("coordinator"), id, "  ")).rejects.toMatchObject({
      code: "RULE_VIOLATION",
      message: "Please give a reason of 5 to 500 characters.",
    });
  });
});

describe("public verification wording", () => {
  it("a revoked certificate is never 'valid until' anything", () => {
    expect(verificationExpiryLabel("valid")).toBe("Valid until");
    expect(verificationExpiryLabel("expired")).toBe("Expired");
    expect(verificationExpiryLabel("revoked")).toBe("Expiry date");
  });
});
