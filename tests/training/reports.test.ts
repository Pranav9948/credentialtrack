import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stage 12.3: the application side of the reporting dashboard without a database - query
 * validation (strict and lenient), the exact function and parameters each loader sends, row
 * mapping, links that keep the filters, wording, and the rendered screens (states, dark mode
 * pairs, responsive layout). tests/db/reports-dashboard.test.ts covers the real database.
 */

// Every loader runs `tx.execute(sql)` inside withDbContext: capture the SQL, answer with rows.
const calls: { sql: string; params: unknown[]; options: unknown }[] = [];
let answer: Record<string, unknown>[] = [];
vi.mock("@/server/db/context", () => ({
  withDbContext: vi.fn(async (_ctx: unknown, work: (tx: unknown) => unknown, options: unknown) =>
    work({
      execute: async (q: SQL) => {
        const { sql, params } = new PgDialect().sqlToQuery(q);
        calls.push({ sql: sql.replace(/\s+/g, " "), params, options });
        return { rows: answer };
      },
    }),
  ),
}));

const reports = await import("@/server/training/reports");
const format = await import("@/app/org/[slug]/_training/report-format");
const ui = await import("@/app/org/[slug]/_training/report-ui");
const views = await import("@/app/org/[slug]/_training/report-views");
const { ServiceUnavailable } = await import("@/app/org/[slug]/_training/certificate-ui");
const { DateRangeFields } = await import("@/app/org/[slug]/_training/date-range-fields");
const { default: ReportsError } = await import("@/app/org/[slug]/reports/error");
const { ForbiddenError, UnavailableError, ValidationError } = await import("@/server/errors");

const ORG = "00000000-0000-4000-8000-0000000000aa";
const USER = "00000000-0000-4000-8000-0000000000bb";
const P = "00000000-0000-4000-8000-000000000001";
const K = "00000000-0000-4000-8000-000000000002";
const staff = { user: { id: USER }, org: { id: ORG }, role: "coordinator" as const };
const learner = { ...staff, role: "learner" as const };
/** Server-rendered HTML without React's `<!-- -->` text separators (so text can be matched). */
const html = (el: ReactElement) => renderToString(el).replace(/<!-- -->/g, "");

beforeEach(() => {
  calls.length = 0;
  answer = [];
});

// =============================================================================== parsing
describe("query parsing", () => {
  it("defaults of every report", () => {
    expect(reports.parseCompletionQuery({}).query).toEqual({});
    expect(reports.parseCohortQuery({}).query).toEqual({
      cohortStatus: "all",
      sort: "start_desc",
      page: 1,
      pageSize: 25,
    });
    expect(reports.parseLearnerQuery({}).query).toEqual({
      enrollmentStatus: "all",
      assessmentStatus: "all",
      eligibility: "all",
      certificateStatus: "all",
      sort: "learner_asc",
      page: 1,
      pageSize: 25,
    });
    expect(reports.parseHoursSummaryQuery({}).query).toEqual({
      category: "all",
      sort: "learner_asc",
      page: 1,
      pageSize: 25,
    });
    expect(reports.parseHoursEntryQuery({}).query).toEqual({
      category: "all",
      status: "all",
      sort: "activity_desc",
      page: 1,
      pageSize: 25,
    });
    expect(reports.parseCertificateQuery({}).query).toEqual({
      status: "all",
      sort: "issued_desc",
      page: 1,
      pageSize: 25,
    });
  });

  it("lenient (pages): invalid values are ignored and reported, the rest still applies", () => {
    const r = reports.parseLearnerQuery({
      program: "nope",
      cohort: K,
      eligibility: "bogus",
      enrollmentStatus: "withdrawn",
      page: "0",
      pageSize: "500",
      learner: ["  ava  ", "ignored"],
      other: "unknown params are ignored",
    });
    expect(r.query).toMatchObject({
      program: undefined,
      cohort: K,
      eligibility: "all",
      enrollmentStatus: "withdrawn",
      page: 1,
      pageSize: 25,
      learner: "ava",
    });
    expect(Object.keys(r.invalid).sort()).toEqual(["eligibility", "page", "pageSize", "program"]);
  });

  it("lenient: a backwards date range is dropped as a whole; a page too far goes back to 1", () => {
    const r = reports.parseHoursEntryQuery({
      submittedFrom: "2026-05-02",
      submittedTo: "2026-05-01",
      approvedFrom: "2026-02-30",
      page: "5000",
      pageSize: "100",
    });
    expect(r.query.submittedFrom).toBeUndefined();
    expect(r.query.submittedTo).toBeUndefined();
    expect(r.query.approvedFrom).toBeUndefined();
    expect(r.query.page).toBe(1);
    // Stage 12.3 correction: an invalid end drops the WHOLE range, with one message.
    expect(r.query.approvedTo).toBeUndefined();
    expect(r.invalid).toEqual({
      submittedTo: "The submission date range ends before it starts.",
      approvedTo: 'The approval "from" date is not a valid date. Use a date like 2027-01-31.',
      page: "That page is too far.",
    });
    const c = reports.parseCertificateQuery({ issuedFrom: "2026-02-01", issuedTo: "2026-01-01" });
    expect(c.invalid.issuedTo).toBe("The issue date range ends before it starts.");
  });

  it("strict (service): unknown parameters, invalid values and long searches are refused", () => {
    expect(reports.cohortQuerySchema.safeParse({ bogus: 1 }).success).toBe(false);
    expect(reports.cohortQuerySchema.safeParse({ cohortStatus: "x" }).success).toBe(false);
    expect(reports.learnerQuerySchema.safeParse({ learner: "x".repeat(101) }).success).toBe(false);
    expect(reports.learnerQuerySchema.safeParse({ learner: "x".repeat(100) }).success).toBe(true);
    expect(reports.certificateQuerySchema.safeParse({ number: "x".repeat(41) }).success).toBe(
      false,
    );
    expect(reports.learnerQuerySchema.safeParse({ pageSize: 101 }).success).toBe(false);
    expect(reports.learnerQuerySchema.safeParse({ pageSize: 100 }).success).toBe(true);
    expect(
      reports.hoursEntryQuerySchema.safeParse({
        approvedFrom: "2026-01-02",
        approvedTo: "2026-01-01",
      }).success,
    ).toBe(false);
  });

  it("report and hours view names", () => {
    expect(reports.parseReportKind("learners")).toBe("learners");
    expect(reports.parseReportKind(["hours", "x"])).toBe("hours");
    expect(reports.parseReportKind("bogus")).toBe("completion");
    expect(reports.parseReportKind(undefined)).toBe("completion");
    expect(reports.parseHoursView("entries")).toBe("entries");
    expect(reports.parseHoursView("x")).toBe("summary");
  });
});

// =============================================================================== date ranges
describe("10-year date-range limit (design §6)", () => {
  const RANGES = [
    ["hours entries", "submittedFrom", "submittedTo", "submission"],
    ["hours entries", "approvedFrom", "approvedTo", "approval"],
    ["certificates", "issuedFrom", "issuedTo", "issue"],
    ["certificates", "expiresFrom", "expiresTo", "expiry"],
  ] as const;
  const strict = (tab: string) =>
    tab === "certificates" ? reports.certificateQuerySchema : reports.hoursEntryQuerySchema;
  const lenient = (tab: string) =>
    tab === "certificates" ? reports.parseCertificateQuery : reports.parseHoursEntryQuery;

  it.each(RANGES)("%s %s/%s: strict schema (service)", (tab, from, to, name) => {
    const ok = (a?: string, b?: string) => strict(tab).safeParse({ [from]: a, [to]: b });
    expect(ok("2026-01-01", "2026-06-30").success).toBe(true); // valid
    expect(ok("2016-03-15", "2026-03-15").success).toBe(true); // exactly 10 years
    expect(ok("2016-02-29", "2026-02-28").success).toBe(true); // exactly 10 years from 29 Feb
    expect(ok("1990-01-01", undefined).success).toBe(true); // open range
    const tooWide = ok("2016-03-15", "2026-03-16");
    expect(tooWide.success).toBe(false);
    expect(tooWide.error?.issues[0]).toMatchObject({
      path: [to],
      message: `The ${name} date range can be at most 10 years.`,
    });
    const backwards = ok("2026-05-02", "2026-05-01");
    expect(backwards.error?.issues[0]?.message).toBe(
      `The ${name} date range ends before it starts.`,
    );
    for (const bad of ["2026-02-30", "2026-13-01", "31/01/2026", "2026-01-01T00:00:00Z"]) {
      expect(ok(bad, "2026-12-31").success, bad).toBe(false);
      expect(ok("2026-01-01", bad).success, bad).toBe(false);
    }
  });

  it.each(RANGES)("%s %s/%s: page parser drops a bad range as a whole", (tab, from, to, name) => {
    const parse = lenient(tab);
    // Valid and exactly 10 years: applied unchanged (plain text, no timezone shift).
    expect(parse({ [from]: "2016-03-15", [to]: "2026-03-15" })).toMatchObject({
      query: { [from]: "2016-03-15", [to]: "2026-03-15" },
      invalid: {},
    });
    for (const [a, b, message] of [
      ["2016-03-15", "2026-03-16", `The ${name} date range can be at most 10 years.`],
      ["2026-05-02", "2026-05-01", `The ${name} date range ends before it starts.`],
      [
        "2026-02-30",
        "2026-03-01",
        `The ${name} "from" date is not a valid date. Use a date like 2027-01-31.`,
      ],
      [
        "2026-01-01",
        "not-a-date",
        `The ${name} "to" date is not a valid date. Use a date like 2027-01-31.`,
      ],
    ]) {
      const r = parse({ [from]: a, [to]: b, program: P });
      expect(r.query[from as keyof typeof r.query], `${a}..${b}`).toBeUndefined();
      expect(r.query[to as keyof typeof r.query], `${a}..${b}`).toBeUndefined();
      expect(r.invalid).toEqual({ [to]: message });
      // The other filters still apply (design §6), and the page says what was not applied.
      expect(r.query.program).toBe(P);
    }
  });

  it("two ranges at once: a bad one is dropped, a good one still applies", () => {
    const r = reports.parseHoursEntryQuery({
      submittedFrom: "2000-01-01",
      submittedTo: "2026-01-01",
      approvedFrom: "2026-01-01",
      approvedTo: "2026-01-31",
      status: "approved",
      category: "practical",
    });
    expect(r.query).toMatchObject({
      submittedFrom: undefined,
      submittedTo: undefined,
      approvedFrom: "2026-01-01",
      approvedTo: "2026-01-31",
      status: "approved",
      category: "practical",
    });
    expect(Object.keys(r.invalid)).toEqual(["submittedTo"]);
    const c = reports.parseCertificateQuery({
      issuedFrom: "2020-01-01",
      issuedTo: "2020-12-31",
      expiresFrom: "2027-01-01",
      expiresTo: "2040-01-01",
      status: "valid",
    });
    expect(c.query).toMatchObject({
      issuedFrom: "2020-01-01",
      issuedTo: "2020-12-31",
      status: "valid",
    });
    expect(c.query.expiresFrom).toBeUndefined();
    expect(c.invalid).toEqual({ expiresTo: "The expiry date range can be at most 10 years." });
  });

  it("the loaders refuse a too-wide range before calling the database", async () => {
    await expect(
      reports.getHoursEntryReport(staff, {
        ...reports.parseHoursEntryQuery({}).query,
        approvedFrom: "2010-01-01",
        approvedTo: "2026-01-01",
      }),
    ).rejects.toThrow("The approval date range can be at most 10 years.");
    await expect(
      reports.getCertificateReport(staff, {
        ...reports.parseCertificateQuery({}).query,
        issuedFrom: "2026-01-02",
        issuedTo: "2026-01-01",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
    // Exactly 10 years reaches the database, as plain YYYY-MM-DD text.
    await reports.getCertificateReport(staff, {
      ...reports.parseCertificateQuery({}).query,
      expiresFrom: "2016-03-15",
      expiresTo: "2026-03-15",
    });
    expect(calls[0].params.slice(7, 9)).toEqual(["2016-03-15", "2026-03-15"]);
  });

  it("the date fields limit the pickers and explain a problem (browser side)", () => {
    const ok = html(
      createElement(DateRangeFields, {
        name: "issue",
        fromLabel: "Issued from",
        fromName: "issuedFrom",
        fromValue: "2016-03-15",
        toLabel: "Issued to",
        toName: "issuedTo",
        toValue: "2026-03-15",
      }),
    );
    // "to" may not be before "from" nor more than 10 years after it; and the reverse.
    const input = (out: string, name: string) =>
      out.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? "";
    expect(input(ok, "issuedTo")).toContain('min="2016-03-15"');
    expect(input(ok, "issuedTo")).toContain('max="2026-03-15"');
    expect(input(ok, "issuedFrom")).toContain('min="2016-03-15"');
    expect(input(ok, "issuedFrom")).toContain('max="2026-03-15"');
    expect(input(ok, "issuedTo")).toContain('value="2026-03-15"');
    expect(ok).not.toContain('role="alert"');
    const wide = html(
      createElement(DateRangeFields, {
        name: "issue",
        fromLabel: "Issued from",
        fromName: "issuedFrom",
        fromValue: "2016-03-15",
        toLabel: "Issued to",
        toName: "issuedTo",
        toValue: "2026-03-16",
      }),
    );
    expect(wide).toContain('role="alert"');
    expect(wide).toContain("The issue date range can be at most 10 years.");
    expect(wide).toContain('aria-invalid="true"');
    expect(wide).toMatch(/dark:text-red-300/);
  });

  it("both report tabs with date ranges use the checked date fields", () => {
    const s = screens();
    for (const n of ["submittedFrom", "submittedTo", "approvedFrom", "approvedTo"]) {
      expect(s.entries).toContain(`name="${n}"`);
    }
    for (const n of ["issuedFrom", "issuedTo", "expiresFrom", "expiresTo"]) {
      expect(s.certificates).toContain(`name="${n}"`);
    }
    expect(s.entries).toContain("a date range can be at most 10 years");
    expect(s.certificates).toContain("a date range can be at most 10 years");
  });

  it("a range that was not applied is clearly reported on the page", () => {
    const { query, invalid } = reports.parseCertificateQuery({
      issuedFrom: "2000-01-01",
      issuedTo: "2026-01-01",
    });
    const out = html(
      createElement(views.CertificatesScreen, {
        slug: "acme",
        invalid,
        options,
        data: page([], query),
      }),
    );
    expect(out).toContain("NOT applied");
    expect(out).toContain("The issue date range can be at most 10 years.");
    // Not listed as an active filter (it is not in effect).
    expect(out).not.toContain("Issued from:");
  });
});

// =============================================================================== loaders
describe("loaders: one function call each, with the right parameters", () => {
  const d = () => ({
    cohorts: reports.parseCohortQuery({}).query,
    learners: reports.parseLearnerQuery({}).query,
    hours: reports.parseHoursSummaryQuery({}).query,
    entries: reports.parseHoursEntryQuery({}).query,
    certificates: reports.parseCertificateQuery({}).query,
  });

  it("completion -> app.report_completion(org, program, cohort)", async () => {
    answer = [
      {
        row_kind: "summary",
        organization_name: "Org",
        total_enrollments: 3,
        generated_at: new Date(),
      },
      { row_kind: "program", program_id: P, program_name: "Alpha", total_enrollments: 3 },
    ];
    const r = await reports.getCompletionReport(staff, { program: P, cohort: K });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("app.report_completion(");
    expect(calls[0].params).toEqual([ORG, P, K]);
    expect(calls[0].options).toEqual({ accessMode: "read only" });
    expect(r.summary.totalEnrollments).toBe(3);
    expect(r.programs.map((p) => p.programName)).toEqual(["Alpha"]);
  });

  it("cohorts -> app.report_cohorts with status, sort, limit and offset; dates as text", async () => {
    await reports.getCohortReport(staff, {
      ...d().cohorts,
      program: P,
      cohortStatus: "active",
      sort: "name_asc",
      page: 3,
      pageSize: 50,
    });
    expect(calls[0].sql).toContain("app.report_cohorts(");
    expect(calls[0].sql).toContain("r.start_date::text AS start_date");
    expect(calls[0].sql).toContain("r.end_date::text AS end_date");
    expect(calls[0].params).toEqual([ORG, P, null, "active", "name_asc", 50, 100]);
  });

  it("learners -> app.report_learners with every filter in order", async () => {
    await reports.getLearnerReport(staff, {
      ...d().learners,
      cohort: K,
      learner: "ava",
      enrollmentStatus: "active",
      assessmentStatus: "passed_all",
      eligibility: "eligible",
      certificateStatus: "valid",
      sort: "eligibility_asc",
    });
    expect(calls[0].sql).toContain("app.report_learners(");
    for (const c of ["enrolled_on", "completed_on", "withdrawn_on", "certificate_expires_on"]) {
      expect(calls[0].sql).toContain(`r.${c}::text AS ${c}`);
    }
    expect(calls[0].params).toEqual([
      ORG,
      null,
      K,
      "ava",
      "active",
      "passed_all",
      "eligible",
      "valid",
      "eligibility_asc",
      25,
      0,
    ]);
  });

  it("hours summary -> app.report_hours_summary", async () => {
    await reports.getHoursSummaryReport(staff, {
      ...d().hours,
      category: "practical",
      sort: "approved_desc",
      page: 2,
    });
    expect(calls[0].sql).toContain("app.report_hours_summary(");
    expect(calls[0].params).toEqual([ORG, null, null, null, "practical", "approved_desc", 25, 25]);
  });

  it("hours entries -> app.report_hours_entries with the date ranges as YYYY-MM-DD", async () => {
    await reports.getHoursEntryReport(staff, {
      ...d().entries,
      status: "submitted",
      submittedFrom: "2026-05-01",
      submittedTo: "2026-05-31",
      approvedFrom: "2026-06-01",
      approvedTo: "2026-06-30",
    });
    expect(calls[0].sql).toContain("app.report_hours_entries(");
    expect(calls[0].sql).toContain("r.activity_date::text AS activity_date");
    expect(calls[0].params).toEqual([
      ORG,
      null,
      null,
      null,
      "all",
      "submitted",
      "2026-05-01",
      "2026-05-31",
      "2026-06-01",
      "2026-06-30",
      "activity_desc",
      25,
      0,
    ]);
  });

  it("certificates -> app.report_certificates (never the verification code)", async () => {
    await reports.getCertificateReport(staff, {
      ...d().certificates,
      status: "expiring_30",
      program: P,
      number: "CT-2026",
      expiresFrom: "2027-01-01",
    });
    expect(calls[0].sql).toContain("app.report_certificates(");
    expect(calls[0].sql).not.toMatch(/verification|SELECT \*/);
    expect(calls[0].params).toEqual([
      ORG,
      "expiring_30",
      P,
      null,
      "CT-2026",
      null,
      null,
      "2027-01-01",
      null,
      "issued_desc",
      25,
      0,
    ]);
  });

  it("my report -> app.my_report(org) only: no learner or enrollment parameter exists", async () => {
    await reports.getMyReport(learner);
    expect(calls[0].sql).toContain("app.my_report(");
    expect(calls[0].params).toEqual([ORG]);
  });

  it("paging uses the database total, not the number of rows on the page", async () => {
    answer = [
      {
        cohort_id: "a",
        cohort_name: "A",
        cohort_status: "active",
        start_date: null,
        end_date: null,
        program_id: P,
        program_name: "x",
        total_count: 120,
      },
    ];
    const row = answer[0];
    // Page 1 of 120: 25 rows shown, the total is still 120.
    answer = Array.from({ length: 25 }, (_, i) => ({ ...row, cohort_id: `c${i}` }));
    const first = await reports.getCohortReport(staff, d().cohorts);
    expect(first.items).toHaveLength(25);
    expect(first.total).toBe(120);
    expect(first.hasNext).toBe(true);
    expect(first.hasPrevious).toBe(false);
    // The last page (rows 101-120): 20 rows, nothing after it.
    answer = Array.from({ length: 20 }, (_, i) => ({ ...row, cohort_id: `d${i}` }));
    const last = await reports.getCohortReport(staff, { ...d().cohorts, page: 5 });
    expect(last.items).toHaveLength(20);
    expect(last.total).toBe(120);
    expect(last.hasNext).toBe(false);
    expect(last.hasPrevious).toBe(true);
    // Past the end: no rows, so no total either (the page says "go back to the first page").
    answer = [];
    const past = await reports.getCohortReport(staff, { ...d().cohorts, page: 9 });
    expect(past).toMatchObject({ items: [], total: 0, hasNext: false, hasPrevious: true });
  });

  it("refuses the wrong role before calling the database", async () => {
    await expect(reports.getLearnerReport(learner, d().learners)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(
      reports.getCohortReport({ ...staff, role: "assessor" }, d().cohorts),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(reports.getMyReport(staff)).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toHaveLength(0);
  });

  it("refuses invalid input before calling the database", async () => {
    await expect(
      reports.getLearnerReport(staff, { ...d().learners, pageSize: 1000 }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });
});

// =============================================================================== mapping
describe("row mapping", () => {
  it("dates must arrive as text: a Date (the driver's local-time conversion) is refused", () => {
    expect(reports.toDateText("2026-02-01")).toBe("2026-02-01");
    expect(reports.toDateText(null)).toBeNull();
    expect(() => reports.toDateText(new Date("2026-02-01T00:00:00Z"))).toThrow(/as text/);
  });

  it("numbers: bigint and numeric arrive as text", () => {
    const c = reports.toCohortItem({
      cohort_id: "c",
      cohort_name: "K",
      cohort_status: "active",
      start_date: "2026-01-31",
      end_date: null,
      program_id: P,
      program_name: "A",
      avg_requirements_met: "1.5",
      approved_minutes_total: "9007199254",
      total_learners: 4,
    });
    expect(c.avgRequirementsMet).toBe(1.5);
    expect(c.approvedMinutesTotal).toBe(9007199254);
    expect(c.startDate).toBe("2026-01-31");
    expect(reports.toCount(null)).toBe(0);
    expect(() => reports.toCount("abc")).toThrow();
  });

  it("completion: the summary row is required; programs keep the database order", () => {
    expect(() => reports.toCompletionReport([], {})).toThrow(/summary/);
    const r = reports.toCompletionReport(
      [
        { row_kind: "summary", organization_name: "Org", completion_percent: null },
        { row_kind: "program", program_name: "B" },
        { row_kind: "program", program_name: "A" },
      ],
      {},
    );
    expect(r.summary.completionPercent).toBeNull();
    expect(r.programs.map((p) => p.programName)).toEqual(["B", "A"]);
  });

  it("errors: unavailable -> 503, 42501 -> 403, 22023 -> 400", () => {
    const pgError = (code: string) => Object.assign(new Error("x"), { code, severity: "ERROR" });
    expect(
      reports.reportErrorFor(Object.assign(new Error("x"), { code: "ECONNREFUSED" })),
    ).toBeInstanceOf(UnavailableError);
    expect(reports.reportErrorFor(pgError("42501"))).toBeInstanceOf(ForbiddenError);
    expect(reports.reportErrorFor(pgError("22023"))).toBeInstanceOf(ValidationError);
    expect(reports.reportErrorFor(pgError("42501")).message).toBe(reports.REPORTS_FORBIDDEN);
  });
});

// =============================================================================== links
describe("links and wording", () => {
  it("the plain address is the default view; only non-default values are written", () => {
    expect(format.reportHref("acme", "completion")).toBe("/org/acme/reports");
    expect(format.reportHref("acme", "learners", reports.parseLearnerQuery({}).query)).toBe(
      "/org/acme/reports?report=learners",
    );
    expect(format.reportHref("acme", "hours-entries", { status: "submitted" })).toBe(
      "/org/acme/reports?report=hours&view=entries&status=submitted",
    );
  });

  it("pages keep every filter; a filter change resets the page", () => {
    const q = {
      ...reports.parseLearnerQuery({}).query,
      cohort: K,
      eligibility: "eligible",
      page: 3,
    };
    const next = format.reportHref("acme", "learners", { ...q, page: 4 });
    expect(next).toContain(`cohort=${K}`);
    expect(next).toContain("eligibility=eligible");
    expect(next).toContain("page=4");
    const f = format.activeFilters("acme", "learners", q);
    const removeCohort = f.find((x) => x.key === "cohort")!.removeHref;
    expect(removeCohort).not.toContain("cohort=");
    expect(removeCohort).not.toContain("page=");
    expect(removeCohort).toContain("eligibility=eligible");
  });

  it("tabs carry program and cohort only (certificates: program only)", () => {
    expect(format.tabHref("acme", "learners", { program: P, cohort: K })).toBe(
      `/org/acme/reports?report=learners&program=${P}&cohort=${K}`,
    );
    expect(format.tabHref("acme", "certificates", { program: P, cohort: K })).toBe(
      `/org/acme/reports?report=certificates&program=${P}`,
    );
    expect(format.tabHref("acme", "completion", {})).toBe("/org/acme/reports");
  });

  it("active filters show names and plain labels; clearing keeps sort and page size", () => {
    const q = {
      ...reports.parseHoursEntryQuery({}).query,
      program: P,
      status: "submitted",
      sort: "learner_asc",
      pageSize: 50,
      page: 2,
    };
    const f = format.activeFilters("acme", "hours-entries", q, {
      programs: new Map([[P, "Alpha"]]),
    });
    expect(f.map((x) => [x.label, x.value])).toEqual([
      ["Program", "Alpha"],
      ["Approval status", "Pending review"],
    ]);
    expect(format.clearFiltersHref("acme", "hours-entries", q)).toBe(
      "/org/acme/reports?report=hours&view=entries&sort=learner_asc&pageSize=50",
    );
    expect(
      format.activeFilters("acme", "certificates", {
        ...reports.parseCertificateQuery({}).query,
        status: "expiring_30",
      })[0],
    ).toMatchObject({ label: "Certificate status", value: "Expiring within 30 days" });
  });

  it("range text uses the database total; empty texts explain why", () => {
    expect(format.rangeText(2, 25, 25, 120, ["learner", "learners"])).toBe(
      "Showing 26–50 of 120 learners",
    );
    expect(format.rangeText(1, 25, 0, 0, ["learner", "learners"])).toBe("0 learners match");
    expect(format.emptyText(3, true, "none")).toMatch(/first page/);
    expect(format.emptyText(1, true, "none")).toMatch(/clear the filters/);
    expect(format.emptyText(1, false, "No learners yet.")).toBe("No learners yet.");
  });

  it("pending hours are never labelled approved", () => {
    expect(format.HOUR_STATUS_LABELS.submitted).toBe("Pending review");
    expect(format.HOUR_STATUS_LABELS.revoked).toBe("Approval revoked");
    expect(ui.HOUR_STATUS_TONES.submitted).not.toBe(ui.HOUR_STATUS_TONES.approved);
    expect(ui.HOUR_STATUS_TONES.revoked).not.toBe(ui.HOUR_STATUS_TONES.approved);
  });

  it("certificate statuses map onto the four shared display states", () => {
    expect(format.certificateDisplayState("expiring_60")).toBe("expiring_soon");
    expect(format.certificateDisplayState("expired")).toBe("expired");
    expect(format.certificateDisplayState("revoked")).toBe("revoked");
    expect(format.certificateDisplayState("valid")).toBe("valid");
  });
});

// =============================================================================== rendering
const options = {
  programs: [{ id: P, name: "Alpha Program", archived: false }],
  cohorts: [{ id: K, name: "K1 Spring", programId: P, programName: "Alpha Program" }],
};
const page = <T, Q>(items: T[], query: Q, total = items.length) => ({
  items,
  query,
  total,
  hasNext: false,
  hasPrevious: false,
});
const learnerRow = {
  enrollmentId: "e1",
  learnerName: "Ava Learner",
  learnerEmail: "ava@example.com",
  programId: P,
  programName: "Alpha Program",
  cohortId: K,
  cohortName: "K1 Spring",
  enrollmentStatus: "active",
  enrolledOn: "2026-02-01",
  completedOn: null,
  withdrawnOn: null,
  withdrawalReason: null,
  requiredMinutes: 600,
  approvedMinutes: 600,
  pendingMinutes: 60,
  requirementsMet: 1,
  requirementsTotal: 1,
  assessmentsPassed: 0,
  assessmentsRequired: 0,
  assessmentStatus: "none_required",
  eligibilityStatus: "eligible",
  certificateNumber: "CT-2026-000001",
  certificateStatus: "valid",
  certificateExpiresOn: "2027-02-01",
};
const entryRow = {
  hourEntryId: "h1",
  enrollmentId: "e1",
  learnerName: null,
  learnerEmail: null,
  programId: P,
  programName: "Alpha Program",
  cohortId: K,
  cohortName: "K1 Spring",
  activityDate: "2026-06-01",
  category: "online",
  minutes: 60,
  status: "submitted",
  submittedAt: new Date("2026-06-01T00:00:00Z"),
  reviewedAt: null,
  reviewerName: null,
  revokedAt: null,
};

function screens() {
  const summary = {
    programId: null,
    programName: null,
    programStatus: null,
    totalLearners: 34,
    totalEnrollments: 35,
    activeEnrollments: 32,
    completedEnrollments: 2,
    withdrawnEnrollments: 1,
    eligibleEnrollments: 1,
    eligibleLearners: 1,
    certificateHolders: 2,
    certificatesValid: 1,
    certificatesExpired: 1,
    certificatesRevoked: 1,
    completionPercent: 6,
  };
  const s = { slug: "acme", invalid: {}, options };
  return {
    completion: html(
      createElement(views.CompletionScreen, {
        ...s,
        data: {
          query: {},
          organizationName: "Acme",
          generatedAt: new Date("2026-12-06T10:00:00Z"),
          summary,
          programs: [
            { ...summary, programId: P, programName: "Alpha Program", programStatus: "active" },
          ],
        },
      }),
    ),
    cohorts: html(
      createElement(views.CohortsScreen, {
        ...s,
        data: page(
          [
            {
              cohortId: K,
              cohortName: "K1 Spring",
              cohortStatus: "active",
              startDate: "2026-01-31",
              endDate: "2026-12-31",
              programId: P,
              programName: "Alpha Program",
              totalLearners: 4,
              activeLearners: 2,
              completedLearners: 1,
              withdrawnLearners: 1,
              requirementsTotal: 1,
              avgRequirementsMet: 0.3,
              approvedMinutesTotal: 700,
              assessmentsRequired: 0,
              assessmentPasses: 0,
              eligibleLearners: 1,
              certificatesValid: 1,
              certificatesExpired: 0,
              certificatesRevoked: 1,
            },
          ],
          reports.parseCohortQuery({}).query,
        ),
      }),
    ),
    learners: html(
      createElement(views.LearnersScreen, {
        ...s,
        data: {
          ...page([learnerRow], { ...reports.parseLearnerQuery({}).query, cohort: K, page: 2 }, 60),
          hasNext: true,
          hasPrevious: true,
        },
      }),
    ),
    hours: html(
      createElement(views.HoursSummaryScreen, {
        ...s,
        data: page(
          [
            {
              enrollmentId: "e1",
              learnerName: "Ava Learner",
              learnerEmail: "ava@example.com",
              programId: P,
              programName: "Alpha Program",
              cohortId: K,
              cohortName: "K1 Spring",
              category: "online",
              submittedMinutes: 60,
              approvedMinutes: 0,
              pendingMinutes: 60,
              rejectedMinutes: 0,
              withdrawnMinutes: 0,
              revokedMinutes: 0,
            },
          ],
          reports.parseHoursSummaryQuery({}).query,
        ),
      }),
    ),
    entries: html(
      createElement(views.HoursEntriesScreen, {
        ...s,
        data: page([entryRow], {
          ...reports.parseHoursEntryQuery({}).query,
          status: "submitted" as const,
        }),
      }),
    ),
    certificates: html(
      createElement(views.CertificatesScreen, {
        ...s,
        data: page(
          [
            {
              certificateId: "c1",
              enrollmentId: "e1",
              certificateNumber: "CT-2026-000001",
              learnerName: "Ava Learner",
              learnerEmail: "ava@example.com",
              programId: P,
              programName: "Alpha Program",
              certificateTitle: "Certificate of Clinical Competence",
              issuedOn: "2026-11-01",
              expiresOn: "2026-12-26",
              daysRemaining: 20,
              status: "expiring_30",
              revokedOn: null,
            },
          ],
          reports.parseCertificateQuery({}).query,
        ),
      }),
    ),
    myReport: html(
      createElement(views.MyReportScreen, {
        slug: "acme",
        items: [{ ...learnerRow, certificateStatus: "expired" }],
      }),
    ),
  };
}

describe("rendered screens", () => {
  it("five tabs, each a link; the selected one is marked", () => {
    const out = html(
      createElement(ui.ReportTabs, { slug: "acme", active: "hours", shared: { program: P } }),
    );
    expect(out.match(/<a /g)).toHaveLength(5);
    for (const label of [
      "Completion",
      "Cohorts",
      "Learner progress",
      "Training hours",
      "Certificates",
    ]) {
      expect(out).toContain(label);
    }
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(out).toMatch(/aria-current="page"[^>]*>Training hours</);
    expect(out).toContain(`report=hours&amp;program=${P}`);
    expect(out).toContain('aria-label="Reports"');
  });

  it("every report renders its figures, filters and table", () => {
    const s = screens();
    expect(s.completion).toContain("Completion rate");
    expect(s.completion).toContain("6%");
    expect(s.completion).toContain("Each person counted once");
    expect(s.cohorts).toContain("2026-01-31 to 2026-12-31");
    expect(s.cohorts).toContain("Cohorts matching the filters");
    expect(s.learners).toContain("ava@example.com");
    expect(s.learners).toContain("+ 1h pending review (not counted)");
    expect(s.learners).toContain("Eligible");
    expect(s.hours).toContain("Pending review");
    expect(s.entries).toContain("Pending review");
    expect(s.entries).toContain("Former member");
    expect(s.certificates).toContain("Expiring soon");
    expect(s.certificates).toContain("20 days left");
    expect(s.myReport).toContain("Expired");
    for (const name of [
      "completion",
      "cohorts",
      "learners",
      "hours",
      "entries",
      "certificates",
    ] as const) {
      expect(s[name], name).toContain('method="get"');
      expect(s[name], name).toContain("Apply filters");
      expect(s[name], name).toContain("Clear filters");
    }
  });

  it("the totals shown are the database's, with the page range separately", () => {
    const out = screens().learners;
    expect(out).toContain("Showing 26–26 of 60 enrollments");
    expect(out).toMatch(/Enrollments matching the filters[\s\S]*?60/);
  });

  it("pagination links keep the filters and change only the page", () => {
    const out = screens().learners;
    expect(out).toContain(`report=learners&amp;cohort=${K}&amp;page=1`.replace("&amp;page=1", ""));
    expect(out).toMatch(new RegExp(`cohort=${K}&amp;page=3`));
    expect(out).toContain("← Previous");
    expect(out).toContain("Next →");
    expect(out).toContain("Page 2 of 3");
  });

  it("active filters are listed with a way to remove each and to clear all", () => {
    const out = screens().learners;
    expect(out).toContain("Active filters:");
    expect(out).toContain("K1 Spring");
    expect(out).toContain("Clear all filters");
    expect(screens().cohorts).toContain("No filters applied");
  });

  it("the hour entry filter form keeps the report and view", () => {
    const out = screens().entries;
    expect(out).toContain('name="report" value="hours"');
    expect(out).toContain('name="view" value="entries"');
    expect(out).not.toContain('name="page"');
  });

  it("empty states", () => {
    const q = reports.parseCohortQuery({}).query;
    const s = { slug: "acme", invalid: {}, options };
    expect(html(createElement(views.CohortsScreen, { ...s, data: page([], q) }))).toContain(
      "No cohorts have been created in this organization yet.",
    );
    expect(
      html(
        createElement(views.CohortsScreen, {
          ...s,
          data: page([], { ...q, cohortStatus: "cancelled" as const }),
        }),
      ),
    ).toContain("Nothing matches these filters.");
    expect(
      html(createElement(views.CohortsScreen, { ...s, data: page([], { ...q, page: 4 }) })),
    ).toContain("Go back to the first page");
    expect(html(createElement(views.MyReportScreen, { slug: "acme", items: [] }))).toContain(
      "You are not enrolled in any program",
    );
  });

  it("invalid filter values are reported", () => {
    const out = html(
      createElement(views.CohortsScreen, {
        slug: "acme",
        invalid: { cohortStatus: "Unknown cohort status." },
        options,
        data: page([], reports.parseCohortQuery({}).query),
      }),
    );
    expect(out).toContain('role="alert"');
    expect(out).toContain("Unknown cohort status.");
  });

  it("loading, unavailable and error states", () => {
    expect(html(createElement(ServiceUnavailable, { what: "Reports" }))).toContain(
      "Reports are temporarily unavailable.",
    );
    const err = html(
      createElement(ReportsError, { error: new Error("secret detail"), reset: () => {} }),
    );
    expect(err).toContain("Something went wrong");
    expect(err).toContain("Try again");
    expect(err).not.toContain("secret detail");
  });

  it("responsive: a table from md up, labelled cards on phones; filters stack on phones", () => {
    const out = screens().learners;
    expect(out).toMatch(/class="hidden overflow-x-auto[^"]*md:block/);
    expect(out).toMatch(/<ul aria-label="Learner progress report" class="[^"]*md:hidden/);
    expect(out).toContain("grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4");
    // Each card value is labelled with its column header.
    expect(out).toMatch(/<dt[^>]*>Eligibility<\/dt>/);
  });

  it("dark mode: every colored surface or text has a dark variant; no fixed colors", () => {
    const all = Object.values(screens()).join("\n");
    expect(all).not.toMatch(/style="/);
    expect(all).not.toMatch(/#[0-9a-f]{3,6}\b(?![^<]*>)/i);
    const classes = [...all.matchAll(/class="([^"]*)"/g)].map((m) => m[1]);
    const colored = /(^|\s)(bg|border|divide)-(white|zinc|green|amber|red|orange)(-\d+)?(\s|$)/;
    let checked = 0;
    for (const c of classes) {
      if (!colored.test(c)) continue;
      const kind = c.match(colored)![2];
      expect(c, c).toMatch(new RegExp(`dark:${kind}-`));
      checked++;
    }
    // Strong text colors always come with a dark pair (zinc-500 reads well on both).
    for (const c of classes) {
      const m = c.match(/(^|\s)text-(zinc-[6-9]00|green-\d+|amber-\d+|red-\d+)(\s|$)/);
      if (m) {
        expect(c, c).toMatch(/dark:text-/);
        checked++;
      }
    }
    // The check really looked at the colored parts (cards, tables, badges, buttons, text).
    expect(checked).toBeGreaterThan(30);
  });
});
