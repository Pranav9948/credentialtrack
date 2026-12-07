import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stage 12.5: CSV exports without a database - cell escaping and formula-injection protection,
 * BOM and line endings, limits checked while building, the exact columns of each report (no
 * internal ids), stored parameters, the page-by-page read (same SQL as the dashboard), the
 * request's mode choice, error mapping and the per-user rate limit.
 * tests/db/report-csv.test.ts covers the real database, files and downloads.
 */

const calls: { sql: string; params: unknown[]; options: unknown }[] = [];
let respond: (sql: string, params: unknown[]) => Record<string, unknown>[] = () => [];
vi.mock("@/server/db/context", () => ({
  withDbContext: vi.fn(async (_ctx: unknown, work: (tx: unknown) => unknown, options: unknown) =>
    work({
      execute: async (q: SQL) => {
        const { sql, params } = new PgDialect().sqlToQuery(q);
        const text = sql.replace(/\s+/g, " ");
        calls.push({ sql: text, params, options });
        return { rows: respond(text, params) };
      },
      insert: () => ({ values: async () => undefined }),
    }),
  ),
}));
vi.mock("@/server/exports/local-worker", () => ({
  exportWorkerDeps: vi.fn(() => null),
  scheduleExportWork: vi.fn(),
}));

const { CSV_BOM, CsvBuilder, csvCell, csvLine } = await import("@/lib/report-exports/csv");
const { ExportBuildError } = await import("@/lib/report-exports/worker");
const csv = await import("@/server/exports/csv-reports");
const requests = await import("@/server/exports/requests");
const reports = await import("@/server/training/reports");
const errors = await import("@/server/errors");

const ORG = "00000000-0000-4000-8000-0000000000aa";
const USER = "00000000-0000-4000-8000-0000000000bb";
const ID = "00000000-0000-4000-8000-000000000011";
const coord = { user: { id: USER }, org: { id: ORG }, role: "coordinator" as const };
/** Keeps the BOM (a default TextDecoder silently drops it). */
const decode = (b: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(b);

beforeEach(() => {
  calls.length = 0;
  respond = () => [];
  requests.exportRequestLimiter.reset();
});

// =================================================================== cells
describe("CSV cells", () => {
  it("plain values, empty for null, ISO dates, numbers as numbers", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(csvCell("Ava Learner")).toBe("Ava Learner");
    expect(csvCell(42)).toBe("42");
    expect(csvCell(-3)).toBe("-3"); // a number, never prefixed
    expect(csvCell(1.5)).toBe("1.5");
    expect(csvCell(true)).toBe("true");
    expect(csvCell(new Date("2026-12-01T10:00:00Z"))).toBe("2026-12-01T10:00:00.000Z");
    expect(() => csvCell(Number.NaN)).toThrow();
  });

  it("quotes commas, quotes and line breaks (quotes doubled)", () => {
    expect(csvCell("Alpha, Beta")).toBe('"Alpha, Beta"');
    expect(csvCell('The "best" cohort')).toBe('"The ""best"" cohort"');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell("a\r\nb")).toBe('"a\r\nb"');
  });

  it("formula injection: text starting with = + - @ tab or CR is prefixed with '", () => {
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("+SUM(A1:A9)")).toBe("'+SUM(A1:A9)");
    expect(csvCell("-2+3")).toBe("'-2+3");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell("\t=1")).toBe("'\t=1");
    expect(csvCell("\r=1")).toBe('"\'\r=1"');
    expect(csvCell('=HYPERLINK("http://evil","click")')).toBe(
      `"'=HYPERLINK(""http://evil"",""click"")"`,
    );
    expect(csvCell("=cmd|' /C calc'!A0")).toBe("'=cmd|' /C calc'!A0");
    // Not at the start: harmless text, unchanged.
    expect(csvCell("Ava = Learner")).toBe("Ava = Learner");
    expect(csvCell("O'Brien")).toBe("O'Brien");
  });

  it("lines end with CRLF", () => {
    expect(csvLine(["a", 1, null, "=x"])).toBe("a,1,,'=x\r\n");
  });
});

// =================================================================== builder
describe("CsvBuilder", () => {
  it("starts with the UTF-8 BOM and the headings; UTF-8 bytes counted exactly", () => {
    const b = new CsvBuilder(["learner_name", "minutes"]);
    b.addRow(["Zoë", 30]);
    const bytes = b.toBytes();
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(decode(bytes)).toBe(`${CSV_BOM}learner_name,minutes\r\nZoë,30\r\n`);
    expect(b.size).toBe(bytes.length);
    expect(b.rowCount).toBe(1);
  });

  it("stops at once beyond the row limit (never truncates)", () => {
    const b = new CsvBuilder(["n"], { maxRows: 2, maxBytes: 1000 });
    b.addRow([1]);
    b.addRow([2]);
    const error = (() => {
      try {
        b.addRow([3]);
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(ExportBuildError);
    expect((error as InstanceType<typeof ExportBuildError>).code).toBe("too_many_rows");
    expect(b.rowCount).toBe(2);
  });

  it("stops at once beyond the byte limit", () => {
    const b = new CsvBuilder(["n"], { maxRows: 100, maxBytes: 20 });
    b.addRow(["12345"]);
    expect(() => b.addRow(["1234567890"])).toThrow(ExportBuildError);
    try {
      b.addRow(["1234567890"]);
    } catch (e) {
      expect((e as InstanceType<typeof ExportBuildError>).code).toBe("too_large");
    }
  });

  it("default limits are the design's: 100,000 rows and 25 MiB", () => {
    const b = new CsvBuilder(["n"]) as unknown as { limits: { maxRows: number; maxBytes: number } };
    expect(b.limits).toEqual({ maxRows: 100_000, maxBytes: 25 * 1024 * 1024 });
  });
});

// =================================================================== columns
describe("report columns (design §5, staff)", () => {
  it("exact headings of each report", () => {
    expect(csv.csvHeadings("completion")).toEqual([
      "organization_name",
      "program_name",
      "program_status",
      "total_learners",
      "total_enrollments",
      "active_enrollments",
      "completed_enrollments",
      "withdrawn_enrollments",
      "eligible_enrollments",
      "eligible_learners",
      "certificate_holders",
      "certificates_valid",
      "certificates_expired",
      "certificates_revoked",
      "completion_percent",
      "generated_at",
    ]);
    expect(csv.csvHeadings("cohorts")).toEqual([
      "cohort_name",
      "cohort_status",
      "start_date",
      "end_date",
      "program_name",
      "total_learners",
      "active_learners",
      "completed_learners",
      "withdrawn_learners",
      "requirements_total",
      "avg_requirements_met",
      "approved_minutes_total",
      "assessments_required",
      "assessment_passes",
      "eligible_learners",
      "certificates_valid",
      "certificates_expired",
      "certificates_revoked",
    ]);
    expect(csv.csvHeadings("learners")).toEqual([
      "learner_name",
      "learner_email",
      "program_name",
      "cohort_name",
      "enrollment_status",
      "enrolled_on",
      "completed_on",
      "withdrawn_on",
      "withdrawal_reason",
      "required_minutes",
      "approved_minutes",
      "pending_minutes",
      "requirements_met",
      "requirements_total",
      "assessments_passed",
      "assessments_required",
      "assessment_status",
      "eligibility_status",
      "certificate_number",
      "certificate_status",
      "certificate_expires_on",
    ]);
    expect(csv.csvHeadings("hours_summary")).toEqual([
      "learner_name",
      "learner_email",
      "program_name",
      "cohort_name",
      "category",
      "submitted_minutes",
      "approved_minutes",
      "pending_minutes",
      "rejected_minutes",
      "revoked_minutes",
    ]);
    expect(csv.csvHeadings("hours_entries")).toEqual([
      "learner_name",
      "learner_email",
      "program_name",
      "cohort_name",
      "activity_date",
      "category",
      "minutes",
      "status",
      "submitted_at",
      "reviewed_at",
      "reviewer_name",
      "revoked_at",
    ]);
    expect(csv.csvHeadings("certificates")).toEqual([
      "certificate_number",
      "learner_name",
      "learner_email",
      "program_name",
      "certificate_title",
      "issued_on",
      "expires_on",
      "days_remaining",
      "status",
      "revoked_on",
    ]);
  });

  it("no heading is an internal id, code, key, note or reason", () => {
    for (const type of csv.CSV_REPORT_TYPES) {
      for (const h of csv.csvHeadings(type)) {
        expect(h, `${type}.${h}`).not.toMatch(/(^|_)id$|code|key|note|description|snapshot/);
      }
      expect(csv.csvHeadings(type).filter((h) => h === "withdrawal_reason").length).toBeLessThan(2);
    }
  });

  it("row values: ids dropped, former members named, nulls empty", () => {
    const row = {
      enrollment_id: ID,
      program_id: ID,
      cohort_id: ID,
      learner_name: null,
      learner_email: null,
      program_name: "Alpha",
      cohort_name: "K1",
      enrollment_status: "active",
      enrolled_on: "2026-02-01",
      completed_on: null,
      withdrawn_on: null,
      withdrawal_reason: null,
      required_minutes: null,
      approved_minutes: 600,
      pending_minutes: "60",
      requirements_met: 1,
      requirements_total: 1,
      assessments_passed: 0,
      assessments_required: 0,
      assessment_status: "none_required",
      eligibility_status: "eligible",
      certificate_number: null,
      certificate_status: null,
      certificate_expires_on: null,
      total_count: 1,
    };
    const values = csv.csvValues("learners", row);
    expect(values).toEqual([
      "(former member)",
      null,
      "Alpha",
      "K1",
      "active",
      "2026-02-01",
      null,
      null,
      null,
      null,
      600,
      60,
      1,
      1,
      0,
      0,
      "none_required",
      "eligible",
      null,
      "none",
      null,
    ]);
    expect(values).not.toContain(ID);
  });

  it("hours entries: a reviewed entry whose reviewer left shows (former member)", () => {
    const base = {
      learner_name: "Ava",
      learner_email: "a@x",
      program_name: "P",
      cohort_name: "K",
      activity_date: "2026-03-01",
      category: "classroom",
      minutes: 30,
      status: "approved",
      submitted_at: new Date("2026-03-02T09:00:00Z"),
      reviewed_at: new Date("2026-03-05T12:00:00Z"),
      reviewer_name: null,
      revoked_at: null,
    };
    expect(csv.csvValues("hours_entries", base)[10]).toBe("(former member)");
    expect(csv.csvValues("hours_entries", { ...base, reviewer_name: "Cam" })[10]).toBe("Cam");
    expect(csv.csvValues("hours_entries", { ...base, reviewed_at: null })[10]).toBeNull();
    expect(csv.csvValues("hours_entries", base)[8]).toEqual(new Date("2026-03-02T09:00:00Z"));
  });

  it("dates must arrive as text (no timezone shift)", () => {
    expect(() =>
      csv.csvValues("cohorts", { cohort_name: "K", start_date: new Date(), end_date: null }),
    ).toThrow("dates must be selected as text");
  });

  it("completion: the summary row has no program name or status", () => {
    const summary = {
      row_kind: "summary",
      organization_name: "Org",
      program_name: "x",
      program_status: "active",
    };
    const program = { ...summary, row_kind: "program", program_name: "Alpha" };
    expect(csv.csvValues("completion", summary).slice(0, 3)).toEqual(["Org", null, null]);
    expect(csv.csvValues("completion", program).slice(0, 3)).toEqual(["Org", "Alpha", "active"]);
  });

  it("file names: report, organization slug and UTC date only", () => {
    expect(csv.csvFileName("hours_entries", "acme-health", new Date("2026-12-07T23:30:00Z"))).toBe(
      "credentialtrack-hours-entries-acme-health-2026-12-07.csv",
    );
    expect(csv.csvFileName("learners", "../../Evil Org", new Date("2026-01-02T00:00:00Z"))).toBe(
      "credentialtrack-learners-evilorg-2026-01-02.csv",
    );
  });
});

// =================================================================== parameters
describe("export parameters", () => {
  it("the validated filters without page/pageSize or empty values", () => {
    const q = reports.parseLearnerQuery({
      eligibility: "eligible",
      page: "3",
      learner: " ava ",
    }).query;
    expect(csv.exportParameters("learners", q)).toEqual({
      learner: "ava",
      enrollmentStatus: "all",
      assessmentStatus: "all",
      eligibility: "eligible",
      certificateStatus: "all",
      sort: "learner_asc",
    });
    expect(csv.exportParameters("completion", {})).toEqual({});
  });

  it("anything the API would refuse is refused", () => {
    expect(() => csv.exportParameters("learners", { eligibility: "bogus" })).toThrow(
      errors.ValidationError,
    );
    expect(() => csv.exportParameters("learners", { hacked: "1" })).toThrow(errors.ValidationError);
    expect(() =>
      csv.exportParameters("certificates", { issuedFrom: "2000-01-01", issuedTo: "2026-01-01" }),
    ).toThrow(errors.ValidationError); // wider than 10 years
  });

  it("learner exports that evaluate every enrollment always run in the background", () => {
    expect(csv.needsBackground("learners", { eligibility: "eligible" })).toBe(true);
    expect(csv.needsBackground("learners", { assessmentStatus: "passed_all" })).toBe(true);
    expect(csv.needsBackground("learners", { certificateStatus: "valid" })).toBe(true);
    expect(csv.needsBackground("learners", { sort: "eligibility_asc" })).toBe(true);
    expect(csv.needsBackground("learners", { learner: "ava" })).toBe(false);
    expect(csv.needsBackground("cohorts", {})).toBe(false);
  });
});

// =================================================================== reading
describe("buildCsvExport (page by page, same SQL as the dashboard)", () => {
  const learnerRow = (n: number, total: number) => ({
    learner_name: `Learner ${n}`,
    learner_email: `l${n}@x.test`,
    program_name: "P",
    cohort_name: "K",
    enrollment_status: "active",
    enrolled_on: "2026-01-01",
    total_count: total,
  });

  it("reads 100 rows per call until a short page, in ONE read-only repeatable-read transaction", async () => {
    respond = (_sql, params) => {
      const offset = Number(params.at(-1));
      const n = Math.max(0, Math.min(100, 230 - offset));
      return Array.from({ length: n }, (_, i) => learnerRow(offset + i, 230));
    };
    const file = await csv.buildCsvExport(coord, "learners", {});
    expect(file.rowCount).toBe(230);
    expect(file.contentType).toBe("text/csv; charset=utf-8");
    expect(calls.map((c) => c.params.slice(-2))).toEqual([
      [100, 0],
      [100, 100],
      [100, 200],
    ]);
    expect(calls.every((c) => c.sql.includes("FROM app.report_learners("))).toBe(true);
    expect(calls[0].options).toEqual({
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    // Exactly the dashboard's SQL for the same query.
    const q = { ...reports.parseLearnerQuery({}).query, page: 1, pageSize: 100 };
    const expected = new PgDialect().sqlToQuery(reports.REPORT_SQL.learners(ORG, q));
    expect(calls[0].sql).toBe(expected.sql.replace(/\s+/g, " "));
    expect(calls[0].params).toEqual(expected.params);
    const lines = decode(file.bytes).split("\r\n");
    expect(lines).toHaveLength(232); // headings + 230 rows + final empty
  });

  it("more than 100,000 rows: refused from the first page, before building", async () => {
    respond = () => [learnerRow(1, 100_001)];
    await expect(csv.buildCsvExport(coord, "learners", {})).rejects.toMatchObject({
      code: "too_many_rows",
    });
    expect(calls).toHaveLength(1);
  });

  it("stops between pages when the worker's time runs out", async () => {
    const controller = new AbortController();
    respond = () => {
      controller.abort();
      return Array.from({ length: 100 }, (_, i) => learnerRow(i, 500));
    };
    await expect(
      csv.buildCsvExport(coord, "learners", {}, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(calls).toHaveLength(1);
  });

  it("a requester without reports:view: permission_lost, nothing read", async () => {
    for (const role of ["assessor", "learner"] as const) {
      await expect(csv.buildCsvExport({ ...coord, role }, "cohorts", {})).rejects.toMatchObject({
        code: "permission_lost",
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("stored parameters are re-validated (tampered values fail the export)", async () => {
    await expect(
      csv.buildCsvExport(coord, "learners", { eligibility: "drop table" }),
    ).rejects.toMatchObject({ code: "internal" });
    expect(calls).toHaveLength(0);
  });

  it("completion: summary first, then programs; one call", async () => {
    respond = () => [
      { row_kind: "program", organization_name: "Org", program_name: "Beta", total_learners: 2 },
      { row_kind: "summary", organization_name: "Org", total_learners: 5 },
    ];
    const text = decode((await csv.buildCsvExport(coord, "completion", {})).bytes);
    const rows = text.split("\r\n").slice(1, 3);
    expect(rows[0].startsWith("Org,,,5,")).toBe(true);
    expect(rows[1].startsWith("Org,Beta,,2,")).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

// =================================================================== requests
describe("requestCsvExport (no database)", () => {
  const fakeDeps = (schedule = vi.fn()) => ({
    workerDeps: () => ({}) as never,
    schedule,
  });

  it("refuses assessors and learners, unknown reports and storage off - before any query", async () => {
    for (const role of ["assessor", "learner"] as const) {
      await expect(
        requests.requestCsvExport({ ...coord, role }, "cohorts", {}, fakeDeps()),
      ).rejects.toBeInstanceOf(errors.ForbiddenError);
    }
    await expect(
      requests.requestCsvExport(coord, "my_report", {}, fakeDeps()),
    ).rejects.toBeInstanceOf(errors.ValidationError);
    await expect(
      requests.requestCsvExport(
        coord,
        "cohorts",
        {},
        { workerDeps: () => null, schedule: vi.fn() },
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", message: requests.EXPORTS_OFF });
    expect(calls).toHaveLength(0);
  });

  it("more than 2,000 rows: background (the worker is scheduled); more than 100,000: refused", async () => {
    const schedule = vi.fn();
    respond = (sql) =>
      sql.includes("request_report_export")
        ? [{ export_id: ID, status: "queued", created: true }]
        : [{ total_count: 2001 }];
    const r = await requests.requestCsvExport(coord, "cohorts", {}, fakeDeps(schedule));
    expect(r).toEqual({ exportId: ID, status: "queued", created: true, mode: "background" });
    expect(schedule).toHaveBeenCalledWith(ID);
    const request = calls.find((c) => c.sql.includes("request_report_export"))!;
    expect(request.params).toEqual([
      ORG,
      "cohorts",
      "csv", // a parameter since Stage 12.7 (csv / pdf); before, the SQL text said 'csv'
      JSON.stringify({ cohortStatus: "all", sort: "start_desc" }),
    ]);

    respond = () => [{ total_count: 100_001 }];
    await expect(requests.requestCsvExport(coord, "cohorts", {}, fakeDeps())).rejects.toMatchObject(
      {
        code: "RULE_VIOLATION",
      },
    );
  });

  it("an identical active export is returned, not created again", async () => {
    const schedule = vi.fn();
    respond = (sql) =>
      sql.includes("request_report_export")
        ? [{ export_id: ID, status: "running", created: false }]
        : [{ total_count: 10 }];
    expect(await requests.requestCsvExport(coord, "cohorts", {}, fakeDeps(schedule))).toEqual({
      exportId: ID,
      status: "running",
      created: false,
      mode: "sync",
    });
    expect(schedule).not.toHaveBeenCalled();
  });

  it("rate limit: 20 requests per user per 10 minutes, then 429", async () => {
    respond = (sql) =>
      sql.includes("request_report_export")
        ? [{ export_id: ID, status: "queued", created: false }]
        : [{ total_count: 1 }];
    for (let i = 0; i < 20; i++) await requests.requestCsvExport(coord, "cohorts", {}, fakeDeps());
    await expect(
      requests.requestCsvExport(coord, "cohorts", {}, fakeDeps()),
    ).rejects.toBeInstanceOf(errors.RateLimitedError);
    // Another user is not affected.
    const other = { ...coord, user: { id: ID } };
    await expect(requests.requestCsvExport(other, "cohorts", {}, fakeDeps())).resolves.toBeTruthy();
    expect(requests.EXPORT_REQUEST_LIMIT).toEqual({ max: 20, windowMs: 600_000 });
  });

  it("database limits become friendly messages", () => {
    const pgError = (detail: string) =>
      Object.assign(new Error("Export limit reached"), { code: "53400", detail });
    expect(requests.exportRequestErrorFor(pgError("user_limit"))).toMatchObject({
      code: "RATE_LIMITED",
      message: expect.stringContaining("2 exports in progress"),
    });
    expect(requests.exportRequestErrorFor(pgError("organization_limit"))).toMatchObject({
      code: "RATE_LIMITED",
      message: expect.stringContaining("5 exports"),
    });
    expect(
      requests.exportRequestErrorFor(new Error("wrapped", { cause: pgError("storage_limit") })),
    ).toMatchObject({
      code: "RULE_VIOLATION",
      message: expect.stringContaining("storage is full"),
    });
    expect(
      requests.exportRequestErrorFor(Object.assign(new Error("x"), { code: "22023" })),
    ).toBeInstanceOf(errors.ValidationError);
    expect(
      requests.exportRequestErrorFor(Object.assign(new Error("x"), { code: "ECONNREFUSED" })),
    ).toBeInstanceOf(errors.UnavailableError);
  });
});
