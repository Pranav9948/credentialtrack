import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { PDFDocument, StandardFonts, type PDFFont } from "pdf-lib";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pdfPages, pdfText, type PdfPageText } from "../pdf-text";

/**
 * Stage 12.7: PDF exports without a database - the table document (header, headings repeated on
 * every page, wrapping, footers "Page X of Y", nothing outside the page), the page and size
 * limits checked WHILE building, each report's columns and display text, the build from the
 * shared page-by-page read, and the request rules (always background; too long for a PDF).
 * Every check reads the SAVED file back (tests/pdf-text.ts). tests/db/report-pdf.test.ts covers
 * the real database, the worker, files and downloads.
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
        if (text.startsWith("SELECT name FROM organizations"))
          return { rows: [{ name: ORG_NAME }] };
        if (text.startsWith("SELECT name FROM programs")) return { rows: [{ name: "Alpha" }] };
        if (text.startsWith("SELECT name FROM cohorts")) return { rows: [{ name: "Spring" }] };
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

const { ExportBuildError, checkBuiltFile } = await import("@/lib/report-exports/worker");
const { EXPORT_LIMITS } = await import("@/lib/report-exports/model");
const doc = await import("@/server/exports/pdf-document");
const pdf = await import("@/server/exports/pdf-reports");
const csv = await import("@/server/exports/csv-reports");
const builders = await import("@/server/exports/builders");
const requests = await import("@/server/exports/requests");
const errors = await import("@/server/errors");

const ORG = "00000000-0000-4000-8000-0000000000aa";
const USER = "00000000-0000-4000-8000-0000000000bb";
const PROGRAM = "00000000-0000-4000-8000-0000000000cc";
const ORG_NAME = "St. Mary's Teaching Hospital";
const coord = { user: { id: USER }, org: { id: ORG }, role: "coordinator" as const };
const NOW = new Date("2026-12-07T14:05:30Z");
const now = () => NOW;
const header = {
  title: "Learner progress report",
  organizationName: ORG_NAME,
  generatedAt: NOW,
  subtitle: "Filters: Enrollment status: Active",
};
const COLUMNS = [
  { heading: "Learner", weight: 3 },
  { heading: "Program", weight: 3 },
  { heading: "Approved hours", weight: 1.2, align: "right" as const },
];

let helvetica: PDFFont;
let helveticaBold: PDFFont;
beforeAll(async () => {
  const d = await PDFDocument.create();
  helvetica = await d.embedFont(StandardFonts.Helvetica);
  helveticaBold = await d.embedFont(StandardFonts.HelveticaBold);
});

beforeEach(() => {
  calls.length = 0;
  respond = () => [];
  requests.exportRequestLimiter.reset();
});

/** Nothing drawn outside the page margins (measured with the real font metrics). */
function expectInsidePage(page: PdfPageText) {
  for (const item of page.items) {
    const font = item.font === "Helvetica-Bold" ? helveticaBold : helvetica;
    const right = item.x + font.widthOfTextAtSize(item.text, item.size);
    expect(item.x, item.text).toBeGreaterThanOrEqual(35.9);
    expect(right, item.text).toBeLessThanOrEqual(page.width - 35.9);
    expect(item.y, item.text).toBeGreaterThanOrEqual(35.9);
    expect(item.y + item.size, item.text).toBeLessThanOrEqual(page.height - 35.9);
  }
}

async function tableDoc(rows: string[][], limits?: { maxBytes: number; maxPages: number }) {
  const w = await doc.ReportPdfWriter.create(doc.A4_LANDSCAPE, header, limits);
  w.startTable(COLUMNS);
  for (const r of rows) w.addRow(r);
  return { writer: w, bytes: await w.finish() };
}

const learnerRows = (count: number) =>
  Array.from({ length: count }, (_, i) => [
    `Learner ${String(i + 1).padStart(3, "0")}`,
    "Alpha",
    "10h",
  ]);

// =================================================================== the document
describe("ReportPdfWriter (the table document)", () => {
  it("one page: header, headings, rows, footer 'Page 1 of 1'", async () => {
    const { bytes, writer } = await tableDoc(learnerRows(3));
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
    const pages = await pdfPages(bytes);
    expect(pages).toHaveLength(1);
    expect(writer.pageCount).toBe(1);
    expect(writer.rowCount).toBe(3);
    const s = pages[0].strings;
    expect(s.slice(0, 5)).toEqual([
      "CredentialTrack",
      "Learner progress report",
      ORG_NAME,
      "Generated 2026-12-07 14:05 UTC",
      "Filters: Enrollment status: Active",
    ]);
    expect(s).toEqual(expect.arrayContaining(["Learner", "Program", "Approved hours"]));
    expect(s).toEqual(expect.arrayContaining(["Learner 001", "Learner 003", "10h"]));
    expect(s.slice(-2)).toEqual([
      "CredentialTrack - Generated 2026-12-07 14:05 UTC",
      "Page 1 of 1",
    ]);
    // Headings are bold, rows regular; page size A4 landscape.
    expect(pages[0].items.find((i) => i.text === "Learner")?.font).toBe("Helvetica-Bold");
    expect(pages[0].items.find((i) => i.text === "Learner 001")?.font).toBe("Helvetica");
    expect([pages[0].width, pages[0].height]).toEqual([841.89, 595.28]);
    expectInsidePage(pages[0]);
  });

  it("several pages: headings repeated, every row exactly once and in order, Page X of Y", async () => {
    const rows = learnerRows(150);
    const { bytes } = await tableDoc(rows);
    const pages = await pdfPages(bytes);
    expect(pages.length).toBeGreaterThanOrEqual(4);
    const seen: string[] = [];
    pages.forEach((p, i) => {
      // The column headings at the top of the table on every page.
      for (const h of ["Learner", "Program", "Approved hours"]) expect(p.strings, h).toContain(h);
      expect(p.strings.at(-1)).toBe(`Page ${i + 1} of ${pages.length}`);
      expect(p.strings).toContain("CredentialTrack - Generated 2026-12-07 14:05 UTC");
      if (i > 0) {
        expect(p.strings[0]).toBe(
          `CredentialTrack - ${ORG_NAME} - Learner progress report (continued)`,
        );
      }
      seen.push(...p.strings.filter((t) => /^Learner \d/.test(t)));
      expectInsidePage(p);
      // Rows stay above the footer.
      const lowest = Math.min(...p.items.filter((t) => /^Learner \d/.test(t.text)).map((t) => t.y));
      expect(lowest).toBeGreaterThan(36 + 16);
    });
    expect(seen).toEqual(rows.map((r) => r[0]));
  });

  it("long text wraps inside its column (never clipped, never outside the page)", async () => {
    const long = `${"Extraordinarily-long-hyphenated-surname ".repeat(4)}Smith`;
    const program = "Advanced Clinical Competence Programme for Intensive Care Nursing ".repeat(3);
    const { bytes } = await tableDoc([[long, program, "1h 30m"]]);
    const [page] = await pdfPages(bytes);
    expectInsidePage(page);
    const body = page.items.slice(page.strings.indexOf("Approved hours") + 1, -2);
    const learner = body.filter((i) => i.x < 60);
    expect(learner.length).toBeGreaterThan(1); // wrapped onto several lines
    // Read back in order, the lines give the whole value (only spaces/cuts differ).
    const squash = (t: string) => t.replace(/\s+/g, "");
    expect(squash(learner.map((i) => i.text).join(""))).toBe(squash(long));
    const programLines = body.filter((i) => i.x > 300 && i.x < 600);
    expect(squash(programLines.map((i) => i.text).join(""))).toBe(squash(program));
  });

  it("a row taller than the space left moves whole to the next page", async () => {
    const tall = ["Tall row", "word ".repeat(200), "1h"];
    const rows = [...learnerRows(30), tall];
    const { bytes } = await tableDoc(rows);
    const pages = await pdfPages(bytes);
    expect(pages.length).toBe(2);
    expect(pages[1].strings).toContain("Tall row");
    expect(pages[0].strings).not.toContain("Tall row");
    // All lines of the tall cell are on the same page as its row.
    expect(pages[0].strings.filter((s) => s.startsWith("word"))).toHaveLength(0);
  });

  it("characters: accents kept, others simplified or '?', control characters removed", async () => {
    const { bytes } = await tableDoc([["Zoë Ünïcode", "Ňováková 李\u0007\u202E", "—"]]);
    const text = await pdfText(bytes);
    expect(text).toContain("Zoë Ünïcode");
    expect(text).toContain("Nováková ?"); // Ň is not in the font: N; á is
    for (const line of (await pdfPages(bytes))[0].strings) {
      expect(line).not.toMatch(/[\u0000-\u001f\u202e]/);
    }
  });

  it("an empty table and a note", async () => {
    const w = await doc.ReportPdfWriter.create(doc.A4_LANDSCAPE, header);
    w.startTable(COLUMNS);
    w.endTable();
    w.note("No rows match the selected filters.");
    const text = await pdfText(await w.finish());
    expect(text).toContain("No rows match the selected filters.");
    expect(text).toContain("Page 1 of 1");
    expect(w.rowCount).toBe(0);
  });

  it("deterministic: the same rows and time give the same bytes", async () => {
    const a = await tableDoc(learnerRows(40));
    const b = await tableDoc(learnerRows(40));
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
  });
});

// =================================================================== limits while building
describe("PDF limits (checked while building)", () => {
  it("the real limits: 10 MiB and 200 pages (design §10); the worker refuses a bigger PDF", () => {
    expect(doc.PDF_LIMITS).toEqual({ maxBytes: 10 * 1024 * 1024, maxPages: 200 });
    expect(EXPORT_LIMITS.maxBytes.pdf).toBe(10 * 1024 * 1024);
    const file = (n: number) => ({
      bytes: new Uint8Array(n),
      rowCount: 1,
      contentType: "application/pdf",
    });
    expect(checkBuiltFile({ format: "pdf" }, file(10 * 1024 * 1024))).toBeNull();
    expect(checkBuiltFile({ format: "pdf" }, file(10 * 1024 * 1024 + 1))).toBe("too_large");
    expect(checkBuiltFile({ format: "csv" }, file(10 * 1024 * 1024 + 1))).toBeNull();
  });

  it("page limit: adding the page after the last allowed one stops with too_large", async () => {
    const limits = { maxBytes: 10 * 1024 * 1024, maxPages: 2 };
    await expect(tableDoc(learnerRows(500), limits)).rejects.toMatchObject({
      code: "too_large",
    });
    await expect(tableDoc(learnerRows(500), limits)).rejects.toBeInstanceOf(ExportBuildError);
    // Exactly at the limit: fine.
    const ok = await tableDoc(learnerRows(40), limits);
    expect((await pdfPages(ok.bytes)).length).toBe(2);
  });

  it("size: the running estimate is an upper bound of the saved file", async () => {
    const { bytes, writer } = await tableDoc(learnerRows(600));
    expect(writer.estimatedBytes).toBeGreaterThanOrEqual(bytes.length);
  });

  it("size boundary: exactly the needed bytes succeeds, one byte less stops immediately", async () => {
    const rows = learnerRows(120);
    const { writer, bytes } = await tableDoc(rows);
    const needed = writer.estimatedBytes;
    const at = await tableDoc(rows, { maxBytes: needed, maxPages: 200 });
    expect(Buffer.from(at.bytes).equals(Buffer.from(bytes))).toBe(true);
    await expect(tableDoc(rows, { maxBytes: needed - 1, maxPages: 200 })).rejects.toMatchObject({
      code: "too_large",
    });
  });

  it("size: a small limit stops part-way through the rows (not after building everything)", async () => {
    const w = await doc.ReportPdfWriter.create(doc.A4_LANDSCAPE, header, {
      maxBytes: 40_000,
      maxPages: 200,
    });
    w.startTable(COLUMNS);
    let added = 0;
    expect(() => {
      for (const r of learnerRows(5_000)) {
        w.addRow(r);
        added++;
      }
    }).toThrow(ExportBuildError);
    expect(added).toBeGreaterThan(10);
    expect(added).toBeLessThan(1_000);
    expect(w.estimatedBytes).toBeGreaterThan(40_000);
  });

  it("row capacity: a report that cannot fit in 200 pages is known before drawing", () => {
    const perPage = doc.ReportPdfWriter.maxRowsPerPage(doc.A4_LANDSCAPE);
    expect(perPage).toBeGreaterThan(20);
    expect(perPage).toBeLessThan(40);
    expect(pdf.pdfRowCapacity("certificates")).toBe(perPage * 200);
    expect(pdf.pdfRowCapacity("learners")).toBe(
      doc.ReportPdfWriter.maxRowsPerPage(doc.A3_LANDSCAPE) * 200,
    );
  });
});

// =================================================================== report definitions
describe("PDF report columns (design §5, the dashboard's wording)", () => {
  it("every paged report has the CSV's (design §5) columns, in the same order", () => {
    for (const type of csv.CSV_REPORT_TYPES) {
      if (type === "completion") continue;
      expect(pdf.pdfHeadings(type), type).toHaveLength(csv.csvHeadings(type).length);
    }
    expect(pdf.pdfHeadings("learners").slice(0, 5)).toEqual([
      "Learner",
      "Email",
      "Program",
      "Cohort",
      "Enrollment",
    ]);
    expect(pdf.pdfHeadings("certificates")[0]).toBe("Certificate number");
  });

  it("every report's headings fit: words are never cut, dates and numbers stay on one line", async () => {
    for (const type of csv.CSV_REPORT_TYPES) {
      const def = pdf.PDF_REPORTS[type];
      const w = await doc.ReportPdfWriter.create(def.page, { ...header, title: def.title });
      w.startTable(def.columns);
      w.addRow(def.columns.map((c) => c.sample ?? (c.align === "right" ? "999h 59m" : "Value")));
      const [page] = await pdfPages(await w.finish());
      const strings = page.strings;
      for (const c of def.columns) {
        for (const word of c.heading.split(" ")) {
          expect(
            strings.some((s) => s.split(" ").includes(word)),
            `${type}: ${c.heading}`,
          ).toBe(true);
        }
        if (c.sample) expect(strings, `${type}: ${c.heading}`).toContain(c.sample);
      }
      expectInsidePage(page);
    }
  });

  it("no heading is an internal id, code, note or key", () => {
    for (const type of csv.CSV_REPORT_TYPES) {
      for (const h of pdf.pdfHeadings(type)) {
        expect(h, `${type}: ${h}`).not.toMatch(/\bid\b|verification|code|note|reason text|key/i);
      }
    }
  });

  it("display text: hours, percentages, averages, labels, dates, empty values", () => {
    const learner = pdf.pdfValues("learners", {
      learner_name: null,
      learner_email: "x@y.test",
      program_name: "P",
      cohort_name: "K",
      enrollment_status: "withdrawn",
      enrolled_on: "2026-02-01",
      completed_on: null,
      withdrawn_on: "2026-03-01",
      withdrawal_reason: "cohort_cancelled",
      required_minutes: null,
      approved_minutes: 90,
      pending_minutes: 600,
      requirements_met: 1,
      requirements_total: 3,
      assessments_passed: 0,
      assessments_required: 0,
      assessment_status: "none_required",
      eligibility_status: "requirements_not_met",
      certificate_number: null,
      certificate_status: null,
      certificate_expires_on: null,
    });
    expect(learner).toEqual([
      "Former member",
      "x@y.test",
      "P",
      "K",
      "Withdrawn",
      "2026-02-01",
      "",
      "2026-03-01",
      "Cohort cancelled",
      "—",
      "1h 30m",
      "10h",
      "1",
      "3",
      "0",
      "0",
      "None required",
      "Requirements not met",
      "",
      "No certificate",
      "",
    ]);
    const completion = pdf.pdfValues("completion", {
      program_name: "P",
      program_status: "archived",
      total_learners: 4,
      completion_percent: 75,
    });
    expect(completion.slice(0, 3)).toEqual(["P", "Archived", "4"]);
    expect(completion.at(-1)).toBe("75%");
    expect(pdf.pdfValues("completion", { completion_percent: null }).at(-1)).toBe("—");
    const cohort = pdf.pdfValues("cohorts", {
      avg_requirements_met: "1.25",
      approved_minutes_total: 125,
    });
    expect(cohort[10]).toBe("1.3");
    expect(cohort[11]).toBe("2h 5m");
    const entry = pdf.pdfValues("hours_entries", {
      learner_name: "A",
      status: "submitted",
      category: "supervised_placement",
      minutes: 45,
      submitted_at: new Date("2026-03-02T23:30:00Z"),
      reviewed_at: "2026-03-05T12:00:00Z",
      reviewer_name: null,
    });
    expect(entry.slice(4)).toEqual([
      "",
      "Supervised placement",
      "45m",
      "Pending review",
      "2026-03-02",
      "2026-03-05",
      "Former member",
      "",
    ]);
    const cert = pdf.pdfValues("certificates", { status: "expiring_30", days_remaining: null });
    expect(cert[7]).toBe("—");
    expect(cert[8]).toBe("Expiring within 30 days");
  });

  it("the filter line: dashboard labels, names for program/cohort, search text never printed", () => {
    expect(pdf.pdfFilterLine("learners", {})).toBeUndefined();
    const line = pdf.pdfFilterLine(
      "learners",
      { program: PROGRAM, eligibility: "eligible", learner: "Zoë Private", sort: "program_asc" },
      { programs: new Map([[PROGRAM, "Alpha"]]) },
    );
    expect(line).toBe("Filters: Program: Alpha; Learner: search applied; Eligibility: Eligible");
    expect(pdf.pdfFilterLine("certificates", { number: "CT-2026-SECRET", status: "revoked" })).toBe(
      "Filters: Certificate status: Revoked; Certificate number: search applied",
    );
  });
});

// =================================================================== building
describe("buildPdfExport (the shared page-by-page read)", () => {
  const learnerRow = (n: number, total: number) => ({
    learner_name: `Learner ${String(n).padStart(3, "0")}`,
    learner_email: `l${n}@x.test`,
    program_name: "Alpha",
    cohort_name: "Spring",
    enrollment_status: "active",
    enrolled_on: "2026-01-01",
    approved_minutes: 600,
    eligibility_status: "eligible",
    certificate_status: "valid",
    total_count: total,
  });
  const paged = (total: number) => (_sql: string, params: unknown[]) => {
    const offset = Number(params.at(-1));
    const n = Math.max(0, Math.min(100, total - offset));
    return Array.from({ length: n }, (_, i) => learnerRow(offset + i + 1, total));
  };

  it("learner progress over 3 database pages: every row, A3 landscape, header and footer", async () => {
    respond = paged(250);
    const file = await pdf.buildPdfExport(coord, "learners", {}, { now });
    expect(file.contentType).toBe("application/pdf");
    expect(file.rowCount).toBe(250);
    const reads = calls.filter((c) => c.sql.includes("FROM app.report_learners("));
    expect(reads.map((c) => c.params.slice(-2))).toEqual([
      [100, 0],
      [100, 100],
      [100, 200],
    ]);
    // The same read-only snapshot as the CSV.
    expect(
      calls.every((c) => (c.options as { accessMode: string }).accessMode === "read only"),
    ).toBe(true);
    const pages = await pdfPages(file.bytes);
    expect([pages[0].width, pages[0].height]).toEqual([1190.55, 841.89]);
    expect(pages[0].strings.slice(0, 4)).toEqual([
      "CredentialTrack",
      "Learner progress report",
      ORG_NAME,
      "Generated 2026-12-07 14:05 UTC",
    ]);
    const names = pages.flatMap((p) => p.strings.filter((s) => /^Learner \d{3}$/.test(s)));
    expect(names).toEqual(
      Array.from({ length: 250 }, (_, i) => `Learner ${String(i + 1).padStart(3, "0")}`),
    );
    for (const [i, p] of pages.entries()) {
      expect(p.strings).toContain("Eligibility");
      expect(p.strings.at(-1)).toBe(`Page ${i + 1} of ${pages.length}`);
      expectInsidePage(p);
    }
    const text = pages.map((p) => p.text).join("\n");
    expect(text).toContain("10h");
    expect(text).toContain("Eligible");
    expect(text).toContain("Valid");
    expect(text).not.toContain(USER);
    expect(text).not.toContain(ORG);
  });

  it("completion: an organization summary section, then the programs table", async () => {
    respond = () => [
      {
        row_kind: "program",
        program_name: "Alpha",
        program_status: "active",
        total_learners: 3,
        completion_percent: 33,
      },
      {
        row_kind: "summary",
        organization_name: ORG_NAME,
        total_learners: 5,
        total_enrollments: 6,
        completion_percent: 50,
        generated_at: "2026-12-07T14:00:00.000Z",
      },
    ];
    const file = await pdf.buildPdfExport(coord, "completion", {}, { now });
    expect(file.rowCount).toBe(2);
    const s = (await pdfPages(file.bytes))[0].strings;
    expect(s[1]).toBe("Organization completion report");
    const at = (t: string) => s.indexOf(t);
    expect(at("Organization summary")).toBeGreaterThan(0);
    expect(at("Programs")).toBeGreaterThan(at("Organization summary"));
    expect(at("Alpha")).toBeGreaterThan(at("Programs"));
    expect(s[at("Completion rate") + 1]).toBe("50%");
    expect(s).toContain("33%");
    expect(s).toContain("2026-12-07 14:00 UTC");
  });

  it("empty reports say so (headings kept); completion without programs too", async () => {
    respond = () => [];
    const text = await pdfText(
      (await pdf.buildPdfExport(coord, "certificates", {}, { now })).bytes,
    );
    expect(text).toContain("Certificate report");
    expect(text).toContain("Certificate number");
    expect(text).toContain("No rows match the selected filters.");
    respond = () => [{ row_kind: "summary", organization_name: ORG_NAME, total_learners: 0 }];
    const c = await pdf.buildPdfExport(coord, "completion", {}, { now });
    expect(c.rowCount).toBe(1);
    expect(await pdfText(c.bytes)).toContain("There are no programs to show.");
  });

  it("the filter line uses names and never the search text", async () => {
    respond = () => [];
    const params = csv.exportParameters("hours_entries", {
      program: PROGRAM,
      learner: "Zoë Private",
      status: "approved",
    });
    const text = await pdfText(
      (await pdf.buildPdfExport(coord, "hours_entries", params, { now })).bytes,
    );
    expect(text).toContain(
      "Filters: Program: Alpha; Learner: search applied; Approval status: Approved",
    );
    expect(text).not.toContain("Zoë Private");
    expect(text).not.toContain(PROGRAM);
  });

  it("refused before drawing: more rows than 200 pages can hold (too_large); > 100,000 (too_many_rows)", async () => {
    respond = paged(pdf.pdfRowCapacity("cohorts") + 1);
    await expect(pdf.buildPdfExport(coord, "cohorts", {}, { now })).rejects.toMatchObject({
      code: "too_large",
    });
    expect(calls.filter((c) => c.sql.includes("app.report_cohorts("))).toHaveLength(1);
    calls.length = 0;
    respond = paged(100_001);
    await expect(pdf.buildPdfExport(coord, "learners", {}, { now })).rejects.toMatchObject({
      code: "too_many_rows",
    });
    expect(calls).toHaveLength(1);
  });

  it("stops part-way when the byte limit is reached (smaller limits injected)", async () => {
    respond = paged(1_000);
    await expect(
      pdf.buildPdfExport(
        coord,
        "learners",
        {},
        { now, limits: { maxBytes: 150_000, maxPages: 200 } },
      ),
    ).rejects.toMatchObject({ code: "too_large" });
    // Stopped long before reading all 10 database pages.
    expect(calls.filter((c) => c.sql.includes("app.report_learners(")).length).toBeLessThan(10);
  });

  it("permission_lost for assessors and learners (nothing read); timeout between pages", async () => {
    for (const role of ["assessor", "learner"] as const) {
      await expect(pdf.buildPdfExport({ ...coord, role }, "cohorts", {})).rejects.toMatchObject({
        code: "permission_lost",
      });
    }
    expect(calls).toHaveLength(0);
    const controller = new AbortController();
    respond = (sql, params) => {
      controller.abort();
      return paged(500)(sql, params);
    };
    await expect(
      pdf.buildPdfExport(coord, "learners", {}, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "timeout" });
  });
});

// =================================================================== worker builders
describe("registered builders (one per report, CSV or PDF by the job's format)", () => {
  const job = (format: string, extra: Record<string, unknown> = {}) =>
    ({
      exportId: "00000000-0000-4000-8000-000000000001",
      claimToken: "00000000-0000-4000-8000-000000000002",
      attempt: 1,
      organizationId: ORG,
      requestedByUserId: USER,
      requesterRole: "coordinator",
      scope: "organization",
      reportType: "cohorts",
      format,
      enrollmentId: null,
      parameters: {},
      createdAt: NOW,
      ...extra,
    }) as never;
  const signal = new AbortController().signal;

  it("the six staff report types are registered (plus evidence packs, Stage 12.8)", () => {
    expect(Object.keys(builders.EXPORT_BUILDERS).sort()).toEqual(
      [...csv.CSV_REPORT_TYPES, "evidence_pack"].sort(),
    );
  });

  it("a pdf job builds a PDF, a csv job a CSV (unchanged), anything else is unsupported", async () => {
    respond = () => [];
    const b = builders.EXPORT_BUILDERS.cohorts!;
    const p = await b(job("pdf"), { signal });
    expect(p.contentType).toBe("application/pdf");
    expect(Buffer.from(p.bytes.slice(0, 5)).toString()).toBe("%PDF-");
    const c = await b(job("csv"), { signal });
    expect(c.contentType).toBe("text/csv; charset=utf-8");
    await expect(b(job("zip"), { signal })).rejects.toMatchObject({ code: "unsupported" });
    await expect(b(job("pdf", { scope: "own" }), { signal })).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(b(job("pdf", { requesterRole: "superuser" }), { signal })).rejects.toMatchObject({
      code: "permission_lost",
    });
  });
});

// =================================================================== requests
describe("requestReportExport (PDF)", () => {
  const deps = () => ({
    workerDeps: () => ({}) as never,
    schedule: vi.fn(),
  });
  const queued = (sql: string) =>
    sql.includes("app.request_report_export(")
      ? [{ export_id: "00000000-0000-4000-8000-000000000009", status: "queued", created: true }]
      : [{ total_count: 5 }];

  it("always in the background (never built during the request), format pdf sent to the database", async () => {
    respond = queued;
    const d = deps();
    const r = await requests.requestReportExport(coord, "cohorts", "pdf", {}, d);
    expect(r).toMatchObject({ status: "queued", mode: "background", created: true });
    expect(d.schedule).toHaveBeenCalledWith(r.exportId);
    const call = calls.find((c) => c.sql.includes("app.request_report_export("))!;
    expect(call.params).toContain("pdf");
    expect(call.params).toContain("cohorts");
  });

  it("refused when the report cannot fit in 200 pages (clear message, nothing queued)", async () => {
    respond = (sql) =>
      sql.includes("app.request_report_export(")
        ? []
        : [{ total_count: pdf.pdfRowCapacity("cohorts") + 1 }];
    await expect(
      requests.requestReportExport(coord, "cohorts", "pdf", {}, deps()),
    ).rejects.toMatchObject({
      message: expect.stringContaining("too long for a PDF"),
    });
    expect(calls.some((c) => c.sql.includes("app.request_report_export("))).toBe(false);
  });

  it("assessors and learners are refused; unknown formats and reports too; CSV unchanged", async () => {
    for (const role of ["assessor", "learner"] as const) {
      await expect(
        requests.requestReportExport({ ...coord, role }, "cohorts", "pdf", {}, deps()),
      ).rejects.toBeInstanceOf(errors.ForbiddenError);
    }
    await expect(
      requests.requestReportExport(coord, "cohorts", "zip", {}, deps()),
    ).rejects.toBeInstanceOf(errors.ValidationError);
    await expect(
      requests.requestReportExport(coord, "my_report", "pdf", {}, deps()),
    ).rejects.toBeInstanceOf(errors.ValidationError);
    expect(calls).toHaveLength(0);
  });

  it("storage off: 503", async () => {
    await expect(
      requests.requestReportExport(
        coord,
        "cohorts",
        "pdf",
        {},
        { workerDeps: () => null, schedule: vi.fn() },
      ),
    ).rejects.toBeInstanceOf(errors.UnavailableError);
  });
});
