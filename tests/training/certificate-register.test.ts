import { describe, expect, it } from "vitest";
import {
  HISTORY_LABELS,
  REGISTER_SORT_OPTIONS,
  REGISTER_STATUS_OPTIONS,
  historyLabel,
  registerEmptyText,
  registerHref,
  registerRangeText,
} from "@/app/org/[slug]/_training/certificate-format";
import {
  CERTIFICATES_UNAVAILABLE,
  DEFAULT_REGISTER_QUERY,
  REGISTER_SORTS,
  REGISTER_STATUSES,
  hasRegisterFilters,
  isTemporarilyUnavailable,
  isoDate,
  parseRegisterQuery,
  registerErrorFor,
  registerQuerySchema,
  toMyCertificate,
  toRegisterItem,
} from "@/server/training/certificate-register";

/**
 * Stage 11.10: the application side of the certificate register - query validation (strict for
 * the API, lenient for the page), links that keep the filters, wording and error mapping. No
 * database (tests/db/certificate-register.test.ts and certificate-api.test.ts cover the rest).
 */

const ID = "00000000-0000-4000-8000-000000000001";
const pgError = (code: string, message: string) =>
  Object.assign(new Error(message), { code, severity: "ERROR" });

describe("registerQuerySchema (the API: strict)", () => {
  it("defaults", () => {
    expect(registerQuerySchema.parse({})).toEqual(DEFAULT_REGISTER_QUERY);
    expect(DEFAULT_REGISTER_QUERY).toEqual({
      status: "all",
      sort: "issued_desc",
      page: 1,
      pageSize: 25,
    });
  });

  it("accepts every status and sort, trims searches, coerces numbers", () => {
    for (const status of REGISTER_STATUSES) {
      expect(registerQuerySchema.parse({ status }).status).toBe(status);
    }
    for (const sort of REGISTER_SORTS) expect(registerQuerySchema.parse({ sort }).sort).toBe(sort);
    expect(
      registerQuerySchema.parse({
        learner: "  Alice ",
        number: " CT-2026 ",
        page: "2",
        pageSize: "100",
        program: ID,
        issuedFrom: "2025-01-01",
        issuedTo: "2025-01-01",
      }),
    ).toMatchObject({
      learner: "Alice",
      number: "CT-2026",
      page: 2,
      pageSize: 100,
      program: ID,
    });
    // Blank values mean "no filter".
    expect(registerQuerySchema.parse({ learner: "  ", program: "" })).toEqual(
      DEFAULT_REGISTER_QUERY,
    );
  });

  it.each([
    [{ status: "bogus" }, "status"],
    [{ sort: "id" }, "sort"],
    [{ page: "0" }, "page"],
    [{ page: "1.5" }, "page"],
    [{ page: "abc" }, "page"],
    [{ pageSize: "101" }, "pageSize"],
    [{ pageSize: "0" }, "pageSize"],
    [{ page: "4002", pageSize: "25" }, "page"],
    [{ program: "x" }, "program"],
    [{ learner: "x".repeat(101) }, "learner"],
    [{ number: "x".repeat(41) }, "number"],
    [{ issuedFrom: "2025-13-01" }, "issuedFrom"],
    [{ expiresTo: "2025-02-29" }, "expiresTo"],
    [{ issuedFrom: "2025-02-02", issuedTo: "2025-02-01" }, "issuedTo"],
    [{ expiresFrom: "2025-02-02", expiresTo: "2025-02-01" }, "expiresTo"],
    [{ colour: "red" }, ""],
  ])("refuses %j", (input, field) => {
    const r = registerQuerySchema.safeParse(input);
    expect(r.success).toBe(false);
    if (field) expect(r.error?.issues.map((i) => i.path[0])).toContain(field);
  });

  it("the largest page that is still allowed (offset 100,000)", () => {
    expect(registerQuerySchema.safeParse({ page: "4001", pageSize: "25" }).success).toBe(true);
    expect(registerQuerySchema.safeParse({ page: "1001", pageSize: "100" }).success).toBe(true);
    expect(registerQuerySchema.safeParse({ page: "1002", pageSize: "100" }).success).toBe(false);
  });

  it("isoDate: real calendar dates only", () => {
    for (const ok of ["2024-02-29", "1900-01-01", "2999-12-31"]) {
      expect(isoDate.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of ["2023-02-29", "2025-1-01", "20250101", "1899-12-31", "3000-01-01", ""]) {
      expect(isoDate.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("parseRegisterQuery (the page: lenient)", () => {
  it("valid values are kept", () => {
    expect(parseRegisterQuery({ status: "revoked", learner: "bo", page: "2" })).toEqual({
      query: { ...DEFAULT_REGISTER_QUERY, status: "revoked", learner: "bo", page: 2 },
      invalid: {},
    });
  });

  it("an invalid value is ignored and reported; the other filters still apply", () => {
    const r = parseRegisterQuery({ status: "bogus", program: "x", learner: "alice" });
    expect(r.query).toMatchObject({ status: "all", program: undefined, learner: "alice" });
    expect(Object.keys(r.invalid).sort()).toEqual(["program", "status"]);
  });

  it("a backwards range is dropped as a whole; a page too far goes back to 1", () => {
    const r = parseRegisterQuery({
      issuedFrom: "2025-03-01",
      issuedTo: "2025-02-01",
      expiresFrom: "2025-01-01",
      page: "999999",
    });
    expect(r.query).toMatchObject({
      issuedFrom: undefined,
      issuedTo: undefined,
      expiresFrom: "2025-01-01",
      page: 1,
    });
    expect(Object.keys(r.invalid).sort()).toEqual(["issuedTo", "page"]);
  });

  it("repeated parameters use the first; Stage 11.8 links (?filter=) keep working", () => {
    expect(parseRegisterQuery({ status: ["expired", "revoked"] }).query.status).toBe("expired");
    expect(parseRegisterQuery({ filter: "expiring_30" }).query.status).toBe("expiring_30");
    expect(parseRegisterQuery({ filter: "expiring_30", status: "valid" }).query.status).toBe(
      "valid",
    );
    // Unknown parameters are ignored by the page (the API refuses them).
    expect(parseRegisterQuery({ colour: "red" }).invalid).toEqual({});
  });

  it("hasRegisterFilters: status or any filter, not paging or sorting", () => {
    expect(hasRegisterFilters(DEFAULT_REGISTER_QUERY)).toBe(false);
    expect(hasRegisterFilters({ ...DEFAULT_REGISTER_QUERY, page: 3, sort: "number_asc" })).toBe(
      false,
    );
    expect(hasRegisterFilters({ ...DEFAULT_REGISTER_QUERY, status: "valid" })).toBe(true);
    expect(hasRegisterFilters({ ...DEFAULT_REGISTER_QUERY, expiresTo: "2025-01-01" })).toBe(true);
  });
});

describe("register links and wording", () => {
  it("registerHref writes only non-default values and keeps filters across pages", () => {
    expect(registerHref("acme", DEFAULT_REGISTER_QUERY)).toBe("/org/acme/certificates");
    const q = { ...DEFAULT_REGISTER_QUERY, status: "revoked" as const, learner: "Ann & Bo" };
    expect(registerHref("acme", q, { page: 2 })).toBe(
      "/org/acme/certificates?status=revoked&learner=Ann+%26+Bo&page=2",
    );
    expect(registerHref("acme", { ...q, page: 4 }, { status: "valid", page: 1 })).toBe(
      "/org/acme/certificates?status=valid&learner=Ann+%26+Bo",
    );
    expect(registerHref("a b", DEFAULT_REGISTER_QUERY)).toBe("/org/a%20b/certificates");
  });

  it("every status and sort has a label", () => {
    expect(REGISTER_STATUS_OPTIONS.map((o) => o.value).sort()).toEqual(
      [...REGISTER_STATUSES].sort(),
    );
    expect(REGISTER_SORT_OPTIONS.map((o) => o.value).sort()).toEqual([...REGISTER_SORTS].sort());
  });

  it("empty states", () => {
    const d = DEFAULT_REGISTER_QUERY;
    expect(registerEmptyText(d, false)).toBe(
      "No certificates have been issued in this organization yet.",
    );
    expect(registerEmptyText({ ...d, status: "revoked" }, true)).toBe(
      "No certificates have been revoked.",
    );
    expect(registerEmptyText({ ...d, status: "valid" }, true)).toBe(
      "No certificates are currently valid.",
    );
    expect(registerEmptyText({ ...d, learner: "zz" }, true)).toBe(
      "No certificates match these filters. Change or reset the filters.",
    );
    expect(registerEmptyText({ ...d, page: 3 }, false)).toMatch(/nothing on this page/);
  });

  it("range text", () => {
    expect(registerRangeText(1, 25, 25, 120)).toBe("Showing 1–25 of 120 certificates");
    expect(registerRangeText(5, 25, 20, 120)).toBe("Showing 101–120 of 120 certificates");
    expect(registerRangeText(1, 25, 1, 1)).toBe("Showing 1–1 of 1 certificate");
    expect(registerRangeText(1, 25, 0, 0)).toBe("0 certificates");
  });

  it("history labels cover every certificate audit action", () => {
    for (const action of [
      "certificate.issued",
      "certificate.document_created",
      "certificate.downloaded",
      "certificate.download_denied",
      "certificate.expiring_soon",
      "certificate.expired",
      "certificate.revoked",
    ]) {
      expect(HISTORY_LABELS[action], action).toBeTruthy();
    }
    expect(historyLabel("something.else")).toBe("Other event");
  });
});

describe("errors and mapping", () => {
  it("connection failures -> 503 with a calm message", () => {
    for (const e of [
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
      pgError("57P03", "the database system is starting up"),
      pgError("53300", "too many clients"),
      new Error("Connection terminated unexpectedly"),
      Object.assign(new Error("Failed query"), { cause: { code: "08006", message: "x" } }),
    ]) {
      expect(isTemporarilyUnavailable(e)).toBe(true);
      expect(registerErrorFor(e)).toMatchObject({
        code: "UNAVAILABLE",
        status: 503,
        message: CERTIFICATES_UNAVAILABLE,
      });
    }
    expect(isTemporarilyUnavailable(new Error("boom"))).toBe(false);
  });

  it("database input refusals -> 400; role refusal -> 403; anything else -> generic 500", () => {
    expect(registerErrorFor(pgError("22023", "Invalid page"))).toMatchObject({
      code: "VALIDATION_FAILED",
      message: "Invalid page.",
    });
    expect(registerErrorFor(pgError("42501", "Only coordinators..."))).toMatchObject({
      code: "FORBIDDEN",
      status: 403,
    });
    const internal = registerErrorFor(pgError("XX000", "secret detail"));
    expect(internal.code).toBe("INTERNAL");
    expect(internal.message).not.toContain("secret");
  });

  const row = {
    certificate_id: ID,
    enrollment_id: ID,
    certificate_number: "CT-2026-ABCD-EFGH",
    certificate_title: "Certificate",
    holder_name: null,
    program_id: ID,
    program_name: "P",
    issued_at: "2026-01-02 10:00:00+00",
    expires_at: null,
    revoked_at: null,
    state: "valid",
    expiry_window: null,
    days_remaining: null,
    total_count: "3",
  };

  it("maps register rows (PostgreSQL date text, empty holder name) and refuses unknown states", () => {
    expect(toRegisterItem(row)).toMatchObject({
      id: ID,
      holderName: "",
      issuedAt: new Date("2026-01-02T10:00:00Z"),
      expiresAt: null,
      state: "valid",
    });
    expect(() => toRegisterItem({ ...row, state: "lost" })).toThrow();
  });

  it("maps a learner's row; canDownload only when the database says true", () => {
    const my = {
      certificate_id: ID,
      certificate_number: "CT-2026-ABCD-EFGH",
      certificate_title: "Certificate",
      program_name: "P",
      issued_at: new Date("2026-01-02T10:00:00Z"),
      expires_at: "2027-01-02 10:00:00+00",
      revoked_at: null,
      state: "valid",
      expiry_window: 30,
      days_remaining: 12,
      can_download: true,
    };
    expect(toMyCertificate(my)).toMatchObject({
      expiresAt: new Date("2027-01-02T10:00:00Z"),
      expiryWindow: 30,
      daysRemaining: 12,
      canDownload: true,
    });
    expect(toMyCertificate({ ...my, can_download: "true" as unknown as boolean }).canDownload).toBe(
      false,
    );
  });
});
