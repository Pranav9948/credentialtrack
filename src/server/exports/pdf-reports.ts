import "server-only";
import { sql } from "drizzle-orm";
import {
  ASSESSMENT_STATUS_LABELS,
  CERTIFICATE_STATUS_LABELS,
  COHORT_STATUS_LABELS,
  ELIGIBILITY_LABELS,
  ENROLLMENT_STATUS_LABELS,
  HOUR_STATUS_LABELS,
  LEARNER_CERTIFICATE_LABELS,
  WITHDRAWAL_REASON_LABELS,
  activeFilters,
  averageText,
  learnerLabel,
  percentText,
  type ReportScreen,
} from "@/app/org/[slug]/_training/report-format";
import { formatMinutes } from "@/app/org/[slug]/_training/format";
import { HOUR_CATEGORY_LABELS } from "@/app/org/[slug]/_training/hours-format";
import { ExportBuildError, type BuiltFile } from "@/lib/report-exports/worker";
import { toCount } from "@/server/training/reports";
import {
  readReportRows,
  type CsvReportType,
  type ReportActor,
  type ReportReadTx,
  type ReportRow,
} from "./csv-reports";
import {
  A3_LANDSCAPE,
  A4_LANDSCAPE,
  PDF_LIMITS,
  ReportPdfWriter,
  pdfTimestamp,
  type PageSize,
  type PdfColumn,
  type PdfLimits,
} from "./pdf-document";

/**
 * PDF exports of the five staff reports (Stage 12.7; design §5, §10, §11, §19). The SAME rows as
 * the dashboard and the CSV: read by `readReportRows` (csv-reports.ts - the shared trusted SQL,
 * one read-only snapshot, the requester's database context). This module only chooses headings
 * and display text - the dashboard's own wording (labels, "1h 30m", "75%", "Former member"),
 * never a new calculation. Columns are design §5's, in its order; nothing hidden is added
 * (no ids, codes, notes, reasons or keys).
 *
 * Every PDF export runs in the background (design §11). Limits: ≤ 200 pages and ≤ 10 MiB, checked
 * while building (pdf-document.ts); a report with clearly more rows than 200 pages can hold is
 * refused before anything is drawn.
 */

export const PDF_CONTENT_TYPE = "application/pdf";

type Row = ReportRow;
type Show = (r: Row) => string;

interface Column extends PdfColumn {
  show: Show;
}

interface PdfReport {
  title: string;
  page: PageSize;
  screen: ReportScreen;
  columns: readonly Column[];
}

// ------------------------------------------------------------------------- display text

const numberOf = (v: unknown): number | null => (v === null || v === undefined ? null : toCount(v));
const plain = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const int: (key: string) => Show = (key) => (r) => {
  const n = numberOf(r[key]);
  return n === null ? "—" : String(n);
};
const minutes: (key: string) => Show = (key) => (r) => {
  const n = numberOf(r[key]);
  return n === null ? "—" : formatMinutes(n);
};
const label =
  (key: string, labels: Record<string, string>, empty = ""): Show =>
  (r) => {
    const v = r[key];
    if (v === null || v === undefined) return empty;
    return labels[String(v)] ?? String(v);
  };
/** A date or a time: YYYY-MM-DD (UTC), as on the dashboard. */
const date: (key: string) => Show = (key) => (r) => {
  const v = r[key];
  if (v === null || v === undefined) return "";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
};
const person =
  (key: string): Show =>
  (r) =>
    learnerLabel((r[key] as string | null) ?? null);

const c = (
  heading: string,
  weight: number,
  show: Show,
  align?: "right",
  sample?: string,
): Column => ({ heading, weight, show, align, sample });
/** Widest one-line values: a date, and a certificate number (CT-YYYY-XXXX-XXXX). */
const DATE_SAMPLE = "0000-00-00";
const NUMBER_SAMPLE = "CT-0000-WWWW-WWWW";
const d = (heading: string, weight: number, key: string) =>
  c(heading, weight, date(key), undefined, DATE_SAMPLE);
const n = (heading: string, key: string, weight = 1.1) => c(heading, weight, int(key), "right");
const m = (heading: string, key: string, weight = 1.2) => c(heading, weight, minutes(key), "right");

const learnerColumns = [
  c("Learner", 2.6, person("learner_name")),
  c("Email", 3, (r) => plain(r.learner_email)),
  c("Program", 2.4, (r) => plain(r.program_name)),
  c("Cohort", 2.2, (r) => plain(r.cohort_name)),
];

const PROGRAM_STATUS = { active: "Active", archived: "Archived" };

/** The completion report's numbers, per program (the summary row is its own section). */
const completionColumns = [
  c("Program", 3.2, (r) => plain(r.program_name)),
  c("Status", 1.3, label("program_status", PROGRAM_STATUS)),
  n("Learners", "total_learners"),
  n("Enrollments", "total_enrollments", 1.3),
  n("Active", "active_enrollments"),
  n("Completed", "completed_enrollments", 1.2),
  n("Withdrawn", "withdrawn_enrollments", 1.2),
  n("Eligible enrollments", "eligible_enrollments", 1.3),
  n("Eligible learners", "eligible_learners", 1.2),
  n("Certificate holders", "certificate_holders", 1.3),
  n("Certificates valid", "certificates_valid", 1.2),
  n("Certificates expired", "certificates_expired", 1.2),
  n("Certificates revoked", "certificates_revoked", 1.2),
  c("Completion rate", 1.3, (r) => percentText(numberOf(r.completion_percent)), "right"),
];

export const PDF_REPORTS: Record<CsvReportType, PdfReport> = {
  completion: {
    title: "Organization completion report",
    page: A4_LANDSCAPE,
    screen: "completion",
    columns: completionColumns,
  },
  cohorts: {
    title: "Cohort report",
    // 18 columns (design §5B): their headings need more than A4 width (measured) - A3 landscape.
    page: A3_LANDSCAPE,
    screen: "cohorts",
    columns: [
      c("Cohort", 2.6, (r) => plain(r.cohort_name)),
      c("Status", 1.3, label("cohort_status", COHORT_STATUS_LABELS)),
      d("Start", 1.55, "start_date"),
      d("End", 1.55, "end_date"),
      c("Program", 2.6, (r) => plain(r.program_name)),
      n("Learners", "total_learners"),
      n("Active", "active_learners"),
      n("Completed", "completed_learners", 1.2),
      n("Withdrawn", "withdrawn_learners", 1.2),
      n("Requirements", "requirements_total", 1.4),
      c(
        "Avg. requirements met",
        1.3,
        (r) => averageText(numberOf(r.avg_requirements_met)),
        "right",
      ),
      m("Approved hours", "approved_minutes_total", 1.4),
      n("Assessments required", "assessments_required", 1.3),
      n("Assessment passes", "assessment_passes", 1.3),
      n("Eligible learners", "eligible_learners", 1.2),
      n("Certificates valid", "certificates_valid", 1.2),
      n("Certificates expired", "certificates_expired", 1.2),
      n("Certificates revoked", "certificates_revoked", 1.2),
    ],
  },
  learners: {
    title: "Learner progress report",
    // 21 columns (design §5C): A3 landscape keeps them readable without shrinking the text.
    page: A3_LANDSCAPE,
    screen: "learners",
    columns: [
      ...learnerColumns,
      c("Enrollment", 1.4, label("enrollment_status", ENROLLMENT_STATUS_LABELS)),
      d("Enrolled", 1.5, "enrolled_on"),
      d("Completed", 1.5, "completed_on"),
      d("Withdrawn", 1.5, "withdrawn_on"),
      c("Withdrawal reason", 1.9, label("withdrawal_reason", WITHDRAWAL_REASON_LABELS)),
      m("Required hours", "required_minutes"),
      m("Approved hours", "approved_minutes"),
      m("Pending review", "pending_minutes"),
      n("Requirements met", "requirements_met", 1.3),
      n("Requirements", "requirements_total", 1.4),
      n("Assessments passed", "assessments_passed", 1.3),
      n("Assessments required", "assessments_required", 1.3),
      c("Assessment status", 1.6, label("assessment_status", ASSESSMENT_STATUS_LABELS)),
      c("Eligibility", 1.8, label("eligibility_status", ELIGIBILITY_LABELS)),
      c("Certificate number", 2, (r) => plain(r.certificate_number), undefined, NUMBER_SAMPLE),
      c(
        "Certificate",
        1.4,
        label("certificate_status", LEARNER_CERTIFICATE_LABELS, LEARNER_CERTIFICATE_LABELS.none),
      ),
      d("Certificate expires", 1.5, "certificate_expires_on"),
    ],
  },
  hours_summary: {
    title: "Training hours report - summary by learner and category",
    page: A4_LANDSCAPE,
    screen: "hours",
    columns: [
      ...learnerColumns,
      c("Category", 2, label("category", HOUR_CATEGORY_LABELS)),
      m("Submitted (not withdrawn)", "submitted_minutes", 1.5),
      m("Approved", "approved_minutes"),
      m("Pending review", "pending_minutes"),
      m("Rejected", "rejected_minutes"),
      m("Approval revoked", "revoked_minutes"),
    ],
  },
  hours_entries: {
    title: "Training hours report - individual entries",
    page: A4_LANDSCAPE,
    screen: "hours-entries",
    columns: [
      ...learnerColumns,
      d("Activity date", 1.5, "activity_date"),
      c("Category", 1.9, label("category", HOUR_CATEGORY_LABELS)),
      m("Time", "minutes", 1.1),
      c("Status", 1.5, label("status", HOUR_STATUS_LABELS)),
      d("Submitted", 1.5, "submitted_at"),
      d("Reviewed", 1.5, "reviewed_at"),
      // Reviewed, but the reviewer is no longer a member -> "Former member" (design §5D).
      c("Reviewer", 2, (r) =>
        r.reviewer_name != null
          ? String(r.reviewer_name)
          : r.reviewed_at != null
            ? learnerLabel(null)
            : "",
      ),
      d("Approval revoked", 1.5, "revoked_at"),
    ],
  },
  certificates: {
    title: "Certificate report",
    page: A4_LANDSCAPE,
    screen: "certificates",
    columns: [
      c("Certificate number", 2.2, (r) => plain(r.certificate_number), undefined, NUMBER_SAMPLE),
      c("Holder", 2.4, person("learner_name")),
      c("Email", 2.8, (r) => plain(r.learner_email)),
      c("Program", 2.4, (r) => plain(r.program_name)),
      c("Title", 2.6, (r) => plain(r.certificate_title)),
      d("Issued", 1.5, "issued_on"),
      d("Expires", 1.5, "expires_on"),
      n("Days remaining", "days_remaining", 1.3),
      c("Status", 1.8, label("status", CERTIFICATE_STATUS_LABELS)),
      d("Revoked", 1.5, "revoked_on"),
    ],
  },
};

export const pdfHeadings = (type: CsvReportType) => PDF_REPORTS[type].columns.map((x) => x.heading);

/** One table row's display text for a database row (pure; exported for tests). */
export const pdfValues = (type: CsvReportType, row: Row): string[] =>
  PDF_REPORTS[type].columns.map((x) => x.show(row));

/** The completion report's organization summary, as "measure - value" pairs (pure). */
export function completionSummary(row: Row): [string, string][] {
  const v = (key: string) => int(key)(row);
  return [
    ["Learners", v("total_learners")],
    ["Enrollments", v("total_enrollments")],
    ["Active enrollments", v("active_enrollments")],
    ["Completed enrollments", v("completed_enrollments")],
    ["Withdrawn enrollments", v("withdrawn_enrollments")],
    ["Eligible enrollments", v("eligible_enrollments")],
    ["Eligible learners", v("eligible_learners")],
    ["Certificate holders", v("certificate_holders")],
    ["Certificates valid", v("certificates_valid")],
    ["Certificates expired", v("certificates_expired")],
    ["Certificates revoked", v("certificates_revoked")],
    ["Completion rate", percentText(numberOf(row.completion_percent))],
    ["Data as of", row.generated_at ? pdfTimestamp(new Date(String(row.generated_at))) : ""],
  ];
}

// ------------------------------------------------------------------------------ limits

/**
 * The most data rows `maxPages` pages could hold if every row were one line (pure). A report
 * with more rows cannot fit and is refused before anything is drawn (`too_large`).
 */
export function pdfRowCapacity(type: CsvReportType, limits: PdfLimits = PDF_LIMITS): number {
  return ReportPdfWriter.maxRowsPerPage(PDF_REPORTS[type].page) * limits.maxPages;
}

// ------------------------------------------------------------------------------ filters

const FREE_TEXT = new Set(["learner", "number"]);

/**
 * The filter line under the title (pure): the dashboard's own "active filters" wording, with
 * program and cohort names. Free-text searches are shown only as "search applied" - the text
 * itself is never printed (it may contain a name; design §9).
 */
export function pdfFilterLine(
  type: CsvReportType,
  parameters: Record<string, unknown>,
  names: { programs?: ReadonlyMap<string, string>; cohorts?: ReadonlyMap<string, string> } = {},
): string | undefined {
  const masked = { ...parameters };
  for (const key of FREE_TEXT) if (masked[key]) masked[key] = "search applied";
  const filters = activeFilters("", PDF_REPORTS[type].screen, masked, names);
  if (filters.length === 0) return undefined;
  return `Filters: ${filters.map((f) => `${f.label}: ${f.value}`).join("; ")}`;
}

async function namesFor(
  tx: ReportReadTx,
  orgId: string,
  parameters: Record<string, unknown>,
): Promise<{
  organizationName: string;
  programs: Map<string, string>;
  cohorts: Map<string, string>;
}> {
  const org = await tx.execute<{ name: string }>(
    sql`SELECT name FROM organizations WHERE id = ${orgId}::uuid`,
  );
  const programs = new Map<string, string>();
  const cohorts = new Map<string, string>();
  if (typeof parameters.program === "string") {
    const { rows } = await tx.execute<{ name: string }>(
      sql`SELECT name FROM programs
           WHERE organization_id = ${orgId}::uuid AND id = ${parameters.program}::uuid`,
    );
    if (rows[0]) programs.set(parameters.program, rows[0].name);
  }
  if (typeof parameters.cohort === "string") {
    const { rows } = await tx.execute<{ name: string }>(
      sql`SELECT name FROM cohorts
           WHERE organization_id = ${orgId}::uuid AND id = ${parameters.cohort}::uuid`,
    );
    if (rows[0]) cohorts.set(parameters.cohort, rows[0].name);
  }
  return { organizationName: org.rows[0]?.name ?? "", programs, cohorts };
}

// ------------------------------------------------------------------------------ building

export interface PdfBuildOptions {
  signal?: AbortSignal;
  /** The generation time (tests). */
  now?: () => Date;
  /** Smaller limits (tests). */
  limits?: PdfLimits;
}

/**
 * Builds the whole PDF as `actor` (the requester). Stops with `too_large` (pages or bytes) or
 * `too_many_rows` (> 100,000, from the first page's count) while reading - the partial document
 * is only in memory and is dropped.
 */
export async function buildPdfExport(
  actor: ReportActor,
  type: CsvReportType,
  parameters: Record<string, unknown>,
  options: PdfBuildOptions = {},
): Promise<BuiltFile> {
  const def = PDF_REPORTS[type];
  const limits = options.limits ?? PDF_LIMITS;
  const generatedAt = options.now?.() ?? new Date();
  let writer: ReportPdfWriter | null = null;
  let rows = 0;
  let summaryDone = false;

  await readReportRows(
    actor,
    type,
    parameters,
    {
      start: async (tx, total) => {
        if (total !== null && total > pdfRowCapacity(type, limits)) {
          throw new ExportBuildError("too_large");
        }
        const names = await namesFor(tx, actor.org.id, parameters);
        writer = await ReportPdfWriter.create(
          def.page,
          {
            title: def.title,
            organizationName: names.organizationName,
            generatedAt,
            subtitle: pdfFilterLine(type, parameters, names),
          },
          limits,
        );
        if (type !== "completion") writer.startTable(def.columns);
      },
      row: (r) => {
        const w = writer!;
        rows++;
        if (type === "completion") {
          if (r.row_kind === "summary") {
            w.section("Organization summary");
            w.startTable([
              { heading: "Measure", weight: 3 },
              { heading: "Value", weight: 2, align: "right" },
            ]);
            for (const [k, v] of completionSummary(r)) w.addRow([k, v]);
            w.endTable();
            summaryDone = true;
            w.section("Programs");
            w.startTable(def.columns);
            return;
          }
          if (!summaryDone) throw new ExportBuildError("internal");
        }
        w.addRow(pdfValues(type, r));
      },
    },
    { signal: options.signal },
  );

  const w = writer as ReportPdfWriter | null;
  if (!w) throw new ExportBuildError("internal");
  if (rows === 0 || (type === "completion" && rows === 1)) {
    w.endTable();
    w.note(
      type === "completion"
        ? "There are no programs to show."
        : "No rows match the selected filters.",
    );
  }
  if (options.signal?.aborted) throw new ExportBuildError("timeout");
  const bytes = await w.finish();
  return { bytes, rowCount: rows, contentType: PDF_CONTENT_TYPE };
}
