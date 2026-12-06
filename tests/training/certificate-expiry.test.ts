import { describe, expect, it } from "vitest";
import {
  DISPLAY_STATE_LABELS,
  EXPIRY_EMPTY_TEXT,
  EXPIRY_FILTER_OPTIONS,
  displayState,
  expiryListHref,
  remainingText,
} from "@/app/org/[slug]/_training/certificate-format";
import { navItemsFor } from "@/components/org-nav";
import {
  EXPIRY_FILTERS,
  MAX_EXPIRY_PAGE,
  parseExpiryQuery,
  toExpiryListItem,
  toExpirySummary,
} from "@/server/training/certificate-expiry";
import { toCertificateView, toDays, toExpiryWindow } from "@/server/training/certificates";

/** Stage 11.8: the pure parts of expiry tracking (wording, query parsing, row mapping). */
describe("displayState: exactly one of four", () => {
  it("revoked > expired > expiring soon > valid", () => {
    expect(displayState({ state: "revoked", expiryWindow: null })).toBe("revoked");
    expect(displayState({ state: "expired", expiryWindow: null })).toBe("expired");
    expect(displayState({ state: "valid", expiryWindow: 30 })).toBe("expiring_soon");
    expect(displayState({ state: "valid", expiryWindow: 90 })).toBe("expiring_soon");
    expect(displayState({ state: "valid", expiryWindow: null })).toBe("valid");
    // A window never makes a revoked or expired certificate "expiring".
    expect(displayState({ state: "revoked", expiryWindow: 30 })).toBe("revoked");
    expect(displayState({ state: "expired", expiryWindow: 30 })).toBe("expired");
  });
  it("labels", () => {
    expect(DISPLAY_STATE_LABELS).toEqual({
      valid: "Valid",
      expiring_soon: "Expiring soon",
      expired: "Expired",
      revoked: "Revoked",
    });
  });
});

describe("remainingText", () => {
  const at = new Date("2027-01-05T10:00:00Z");
  it("wording for each case", () => {
    expect(
      remainingText({ state: "valid", expiresAt: null, daysRemaining: null, expiryWindow: null }),
    ).toBe("Never expires");
    expect(
      remainingText({ state: "valid", expiresAt: at, daysRemaining: 1, expiryWindow: 30 }),
    ).toBe("Expires in 1 day (2027-01-05)");
    expect(
      remainingText({ state: "valid", expiresAt: at, daysRemaining: 45, expiryWindow: 60 }),
    ).toBe("Expires in 45 days (2027-01-05)");
    expect(
      remainingText({ state: "valid", expiresAt: at, daysRemaining: 200, expiryWindow: null }),
    ).toBe("Expires 2027-01-05");
    expect(
      remainingText({ state: "expired", expiresAt: at, daysRemaining: 0, expiryWindow: null }),
    ).toBe("Expired today (2027-01-05)");
    expect(
      remainingText({ state: "expired", expiresAt: at, daysRemaining: -1, expiryWindow: null }),
    ).toBe("Expired 1 day ago (2027-01-05)");
    expect(
      remainingText({ state: "expired", expiresAt: at, daysRemaining: -12, expiryWindow: null }),
    ).toBe("Expired 12 days ago (2027-01-05)");
    expect(
      remainingText({ state: "revoked", expiresAt: at, daysRemaining: 5, expiryWindow: null }),
    ).toBe("");
  });
});

describe("expiry query string", () => {
  it("defaults, valid values and fallbacks", () => {
    expect(parseExpiryQuery({})).toEqual({
      query: { filter: "expiring_30", page: 1 },
      valid: true,
    });
    expect(parseExpiryQuery({ filter: "expired", page: "3" })).toEqual({
      query: { filter: "expired", page: 3 },
      valid: true,
    });
    for (const raw of [
      { filter: "all" },
      { page: "0" },
      { page: "-1" },
      { page: "1.5" },
      { page: "abc" },
      { page: String(MAX_EXPIRY_PAGE + 1) },
      { filter: "expired'; DROP TABLE certificates;--" },
    ]) {
      expect(parseExpiryQuery(raw), JSON.stringify(raw)).toEqual({
        query: { filter: "expiring_30", page: 1 },
        valid: false,
      });
    }
    // Repeated parameters (arrays) are treated as missing.
    expect(parseExpiryQuery({ filter: ["expired", "revoked"] }).query.filter).toBe("expiring_30");
  });

  it("tabs, empty texts and links cover every filter", () => {
    expect(EXPIRY_FILTER_OPTIONS.map((o) => o.value)).toEqual([...EXPIRY_FILTERS]);
    for (const f of EXPIRY_FILTERS) expect(EXPIRY_EMPTY_TEXT[f]).toBeTruthy();
    expect(expiryListHref("acme", "expiring_60")).toBe("/org/acme/certificates?filter=expiring_60");
    expect(expiryListHref("acme", "expired", 2)).toBe(
      "/org/acme/certificates?filter=expired&page=2",
    );
  });
});

describe("row mapping", () => {
  it("windows and days from the database", () => {
    expect([30, "60", 90, null, undefined, 45, "x"].map(toExpiryWindow)).toEqual([
      30,
      60,
      90,
      null,
      null,
      null,
      null,
    ]);
    expect([5, "-3", null, "1.5", "x"].map(toDays)).toEqual([5, -3, null, null, null]);
  });

  it("summary (missing row -> zeros) and list items", () => {
    expect(toExpirySummary([])).toEqual({
      active: 0,
      noExpiry: 0,
      within30: 0,
      within60: 0,
      within90: 0,
      expired: 0,
      revoked: 0,
    });
    const row = {
      certificate_id: "c",
      enrollment_id: "e",
      certificate_number: "CT-2026-AAAA-BBBB",
      certificate_title: "T",
      holder_name: "Ada",
      program_name: "P",
      issued_at: "2025-12-06 10:00:00+00",
      expires_at: "2026-12-26 10:00:00+00",
      revoked_at: null,
      state: "valid",
      expiry_window: 30,
      days_remaining: "20",
      total_count: 1,
    };
    const item = toExpiryListItem(row);
    expect(item).toMatchObject({ expiryWindow: 30, daysRemaining: 20, holderName: "Ada" });
    expect(item.expiresAt).toEqual(new Date("2026-12-26T10:00:00Z"));
    expect(() => toExpiryListItem({ ...row, state: "flagged" })).toThrow();
  });

  it("certificate views without the new columns stay valid (window/days null)", () => {
    const view = toCertificateView({
      id: "c",
      certificate_number: "CT-2026-AAAA-BBBB",
      title: "T",
      issued_at: "2025-12-06 10:00:00+00",
      expires_at: null,
      status: "valid",
      state: "valid",
      revoked_at: null,
      requirement_count: 1,
    });
    expect(view).toMatchObject({ expiryWindow: null, daysRemaining: null });
  });
});

describe("navigation", () => {
  it("Certificates is shown to owner, admin and coordinator only", () => {
    const has = (role: Parameters<typeof navItemsFor>[0]) =>
      navItemsFor(role).some((i) => i.key === "certificates");
    expect(
      ["owner", "admin", "coordinator", "assessor", "learner"].map((r) => has(r as never)),
    ).toEqual([true, true, true, false, false]);
  });
});
