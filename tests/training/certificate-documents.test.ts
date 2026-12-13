import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CERTIFICATE_STATE_LABELS,
  VERIFICATION_HEADLINES,
  certificateDownloadHref,
} from "@/app/org/[slug]/_training/certificate-format";
import { clientAddress, createRateLimiter } from "@/server/rate-limit";
import { certificateFileName, verificationUrl } from "@/server/training/certificate-documents";
import {
  MAX_CERTIFICATE_PDF_BYTES,
  organizationInitials,
  pdfDate,
  renderCertificatePdf,
  toFontText,
  wrapText,
} from "@/server/training/certificate-pdf";
import {
  normalizeVerificationCode,
  toPublicVerification,
} from "@/server/training/certificate-verification";

/** Stage 11.7: the pure parts of certificate documents and public verification. */
const CODE = "0A1B-2C3D-4E5F-6071-8293-A4B5";

describe("normalizeVerificationCode", () => {
  it("accepts any case, with or without dashes/spaces, and returns the canonical form", () => {
    for (const input of [
      CODE,
      CODE.toLowerCase(),
      CODE.replace(/-/g, ""),
      ` ${CODE.replace(/-/g, " ")} `,
      "0a1b2c3d-4e5f6071-8293a4b5",
    ]) {
      expect(normalizeVerificationCode(input), input).toBe(CODE);
    }
  });

  it("rejects anything that cannot be a code", () => {
    for (const input of [
      "",
      "0A1B",
      `${CODE}0`,
      CODE.slice(0, -1),
      CODE.replace("A", "G"),
      `${CODE}/../x`,
      "x".repeat(65),
      `${"0".repeat(24)}${" ".repeat(41)}`,
      null,
      undefined,
      42,
    ]) {
      expect(normalizeVerificationCode(input), String(input)).toBeNull();
    }
  });
});

describe("toPublicVerification", () => {
  const row = {
    state: "valid",
    certificate_number: "CT-2026-ABCD-EFGH",
    certificate_title: "Certificate",
    holder_name: "Ada Lovelace",
    organization_name: "Org",
    issued_at: "2026-12-06 10:00:00+00",
    expires_at: null,
    revoked_at: null,
  };
  it("maps one row; no rows -> null", () => {
    expect(toPublicVerification([row])).toEqual({
      state: "valid",
      number: "CT-2026-ABCD-EFGH",
      title: "Certificate",
      holderName: "Ada Lovelace",
      organizationName: "Org",
      issuedAt: new Date("2026-12-06T10:00:00Z"),
      expiresAt: null,
      revokedAt: null,
    });
    expect(toPublicVerification([])).toBeNull();
  });
  it("refuses unknown states and several rows", () => {
    expect(() => toPublicVerification([{ ...row, state: "pending" }])).toThrow();
    expect(() => toPublicVerification([row, row])).toThrow();
  });
});

describe("clientAddress", () => {
  const h = (value: string | null) => ({ get: () => value });
  it("uses the LAST X-Forwarded-For entry (added by the load balancer)", () => {
    expect(clientAddress(h("1.1.1.1, 203.0.113.7"))).toBe("203.0.113.7");
    expect(clientAddress(h("203.0.113.7"))).toBe("203.0.113.7");
    expect(clientAddress(h("2001:DB8::1"))).toBe("2001:db8::1");
  });
  it("anything else shares one bucket", () => {
    expect(clientAddress(h(null))).toBe("unknown");
    expect(clientAddress(h(""))).toBe("unknown");
    expect(clientAddress(h("1.1.1.1, evil<script>"))).toBe("unknown");
  });
});

describe("createRateLimiter", () => {
  it("allows max requests per window per key, then refuses until the window passes", () => {
    const limiter = createRateLimiter({ max: 3, windowMs: 1000 });
    expect([1, 2, 3, 4].map(() => limiter.take("a", 0))).toEqual([true, true, true, false]);
    expect(limiter.take("b", 0)).toBe(true);
    expect(limiter.take("a", 999)).toBe(false);
    expect(limiter.take("a", 1000)).toBe(true);
    limiter.reset();
    expect(limiter.take("a", 1000)).toBe(true);
  });
});

describe("certificate PDF text", () => {
  const latin1 = new Set(
    [...Array(256).keys()].filter((c) => c >= 0x20 && (c < 0x7f || c >= 0xa0)),
  );
  it("keeps supported characters, simplifies accents, replaces the rest with '?'", () => {
    expect(toFontText("Zoë Müller", latin1)).toBe("Zoë Müller");
    expect(toFontText("Ňováková", latin1)).toBe("Nováková");
    expect(toFontText("李 Wei", latin1)).toBe("? Wei");
    expect(toFontText("a\u0000b‮c\nd", latin1)).toBe("a b c d");
  });

  it("wraps to the width, cuts long words and ends with '...' beyond the line limit", () => {
    const measure = (s: string) => s.length;
    expect(wrapText("aa bb cc", 3, measure, 5)).toEqual(["aa bb", "cc"]);
    expect(wrapText("abcdefghij", 3, measure, 4)).toEqual(["abcd", "efgh", "ij"]);
    const cut = wrapText("one two three four five six", 2, measure, 9);
    expect(cut).toHaveLength(2);
    expect(cut[1].endsWith("...")).toBe(true);
    expect(cut.every((l) => l.length <= 9)).toBe(true);
  });

  it("dates are UTC calendar dates", () => {
    expect(pdfDate(new Date("2026-12-31T23:30:00Z"))).toBe("31 December 2026");
  });
});

describe("renderCertificatePdf", () => {
  const input = {
    number: "CT-2026-ABCD-EFGH",
    title: "Certificate of Clinical Competence",
    holderName: "Ada Lovelace",
    organizationName: "Synthetic Org",
    issuedAt: new Date("2026-12-06T10:00:00Z"),
    expiresAt: null,
    verificationCode: CODE,
    verificationUrl: verificationUrl(CODE, "https://app.example.com/"),
  };
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

  it("is a small, deterministic PDF", async () => {
    const a = await renderCertificatePdf(input);
    const b = await renderCertificatePdf(input);
    expect(Buffer.from(a.slice(0, 5)).toString()).toBe("%PDF-");
    expect(a.length).toBeLessThan(MAX_CERTIFICATE_PDF_BYTES);
    expect(sha(a)).toBe(sha(b));
    expect(sha(await renderCertificatePdf({ ...input, holderName: "Someone Else" }))).not.toBe(
      sha(a),
    );
  });

  it("handles empty, very long and non-Latin text without failing", async () => {
    for (const holderName of ["", "李".repeat(50), "W".repeat(500)]) {
      const pdf = await renderCertificatePdf({ ...input, holderName, title: "x ".repeat(300) });
      expect(pdf.length).toBeGreaterThan(500);
    }
  });
});

describe("organizationInitials (the seal)", () => {
  it("takes up to four initials, skipping small joining words", () => {
    expect(organizationInitials("Kerala Medical Education Centre")).toBe("KMEC");
    expect(organizationInitials("The Royal College of Nursing and Midwifery")).toBe("RCNM");
    expect(organizationInitials("acme")).toBe("A");
    expect(organizationInitials("St. John & (Ambulance) 24")).toBe("SJA2");
    expect(organizationInitials("")).toBe("");
    expect(organizationInitials("-")).toBe("");
  });
});

describe("links and names", () => {
  it("verification link: the app URL plus /verify/{code}", () => {
    expect(verificationUrl(CODE, "https://app.example.com/")).toBe(
      `https://app.example.com/verify/${CODE}`,
    );
    expect(verificationUrl(CODE, "http://localhost:3000")).toBe(
      `http://localhost:3000/verify/${CODE}`,
    );
  });

  it("file name: the certificate number only", () => {
    expect(certificateFileName("CT-2026-ABCD-EFGH")).toBe("certificate-CT-2026-ABCD-EFGH.pdf");
    expect(certificateFileName('CT/../"x')).toBe("certificate-CTx.pdf");
  });

  it("download link: managers always; the learner unless revoked; others never", () => {
    const c = (state: "valid" | "expired" | "revoked") => ({ id: "c1", state });
    const href = "/org/acme/certificates/c1/download";
    for (const state of ["valid", "expired", "revoked"] as const) {
      expect(certificateDownloadHref("acme", c(state), "manager")).toBe(href);
      expect(certificateDownloadHref("acme", c(state), "other")).toBeNull();
    }
    expect(certificateDownloadHref("acme", c("valid"), "learner")).toBe(href);
    expect(certificateDownloadHref("acme", c("expired"), "learner")).toBe(href);
    expect(certificateDownloadHref("acme", c("revoked"), "learner")).toBeNull();
  });

  it("every state has a label and a verification headline", () => {
    for (const state of ["valid", "expired", "revoked"] as const) {
      expect(CERTIFICATE_STATE_LABELS[state]).toBeTruthy();
      expect(VERIFICATION_HEADLINES[state]).toMatch(/certificate/);
    }
  });
});
