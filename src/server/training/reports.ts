import "server-only";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import { COHORT_STATUSES, HOUR_CATEGORIES } from "@/server/db/schema";
import {
  AppError,
  ForbiddenError,
  InternalError,
  UnavailableError,
  ValidationError,
  databaseError,
  fromDatabaseError,
} from "@/server/errors";
import {
  REGISTER_SORTS,
  REGISTER_STATUSES,
  isTemporarilyUnavailable,
  isoDate,
} from "./certificate-register";
import { dbContext, idParam, type OrgActor } from "./common";
import { dateRangeError } from "@/lib/date-range";

/**
 * Reporting dashboard (Stage 12.3): the five staff reports and the learner's own report.
 *
 * PostgreSQL does ALL the work (drizzle/0035_report_functions.sql): it checks the role and the
 * organization again, filters, sorts, counts, pages and decides eligibility. This module only
 * validates the input (Zod - strict for a future API, lenient for the pages), calls ONE function
 * per request and maps the rows. It never reads the underlying tables for report data and never
 * calculates eligibility, hours or certificate states itself.
 *
 * Calendar dates (DATE columns) are selected as text (`::text`): the pg driver would otherwise
 * turn them into a local-time JavaScript Date and shift the day in timezones west of UTC (or
 * east, depending on the server). Timestamps (timestamptz) stay Date objects (exact instants).
 */
type Actor = OrgActor & { role: OrgAccess["role"] };

// ------------------------------------------------------------------------------- constants

export const REPORT_KINDS = ["completion", "cohorts", "learners", "hours", "certificates"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const HOURS_VIEWS = ["summary", "entries"] as const;
export type HoursView = (typeof HOURS_VIEWS)[number];

export const COHORT_STATUS_FILTERS = ["all", ...COHORT_STATUSES] as const;
export const COHORT_SORTS = ["start_desc", "name_asc", "program_asc"] as const;
export const ENROLLMENT_STATUS_FILTERS = ["all", "active", "completed", "withdrawn"] as const;
export const ASSESSMENT_STATUS_FILTERS = [
  "all",
  "none_required",
  "passed_all",
  "in_progress",
] as const;
export const ELIGIBILITY_FILTERS = [
  "all",
  "eligible",
  "requirements_not_met",
  "withdrawn",
  "no_requirements",
] as const;
export const LEARNER_CERTIFICATE_FILTERS = ["all", "none", "valid", "expired", "revoked"] as const;
export const LEARNER_SORTS = [
  "learner_asc",
  "program_asc",
  "enrolled_desc",
  "eligibility_asc",
] as const;
export const HOUR_CATEGORY_FILTERS = ["all", ...HOUR_CATEGORIES] as const;
export const HOURS_SUMMARY_SORTS = ["learner_asc", "program_asc", "approved_desc"] as const;
export const HOUR_STATUS_FILTERS = [
  "all",
  "submitted",
  "approved",
  "rejected",
  "withdrawn",
  "revoked",
] as const;
export const HOURS_ENTRY_SORTS = ["activity_desc", "submitted_desc", "learner_asc"] as const;
export const CERTIFICATE_STATUS_FILTERS = REGISTER_STATUSES;
export const CERTIFICATE_SORTS = REGISTER_SORTS;

export const REPORT_DEFAULT_PAGE_SIZE = 25;
/** The database refuses more than 100 rows per page (0035). */
export const REPORT_MAX_PAGE_SIZE = 100;
/** The database refuses offsets beyond 100,000. */
export const REPORT_MAX_OFFSET = 100_000;
export const REPORT_LEARNER_SEARCH_MAX = 100;
export const REPORT_NUMBER_SEARCH_MAX = 40;

// ------------------------------------------------------------------------------- fields

const blankToUndefined = (v: unknown) =>
  v === null || (typeof v === "string" && v.trim() === "") ? undefined : v;

const optionalId = z.preprocess(blankToUndefined, idParam.optional());
const optionalDate = z.preprocess(blankToUndefined, isoDate.optional());
const text = (max: number, label: string) =>
  z.preprocess(
    blankToUndefined,
    z
      .string()
      .trim()
      .max(max, { message: `${label} can be at most ${max} characters.` })
      .optional(),
  );
const choice = <T extends readonly [string, ...string[]]>(values: T, message: string) =>
  z.preprocess(blankToUndefined, z.enum(values, { message }).default(values[0] as never));
const page = z.preprocess(
  blankToUndefined,
  z.coerce
    .number({ message: "The page must be a whole number." })
    .int({ message: "The page must be a whole number." })
    .min(1, { message: "The page must be 1 or more." })
    .default(1),
);
const pageSize = z.preprocess(
  blankToUndefined,
  z.coerce
    .number({ message: "The page size must be a whole number." })
    .int({ message: "The page size must be a whole number." })
    .min(1, { message: `The page size must be 1 to ${REPORT_MAX_PAGE_SIZE}.` })
    .max(REPORT_MAX_PAGE_SIZE, { message: `The page size must be 1 to ${REPORT_MAX_PAGE_SIZE}.` })
    .default(REPORT_DEFAULT_PAGE_SIZE),
);
const learner = text(REPORT_LEARNER_SEARCH_MAX, "The learner search");

/** Report A: organization completion (no paging - one summary row and one row per program). */
export const completionFields = { program: optionalId, cohort: optionalId };

/** Report B: cohorts. */
export const cohortFields = {
  program: optionalId,
  cohort: optionalId,
  cohortStatus: choice(COHORT_STATUS_FILTERS, "Unknown cohort status."),
  sort: choice(COHORT_SORTS, "Unknown sort order."),
  page,
  pageSize,
};

/** Report C: learner progress. */
export const learnerFields = {
  program: optionalId,
  cohort: optionalId,
  learner,
  enrollmentStatus: choice(ENROLLMENT_STATUS_FILTERS, "Unknown enrollment status."),
  assessmentStatus: choice(ASSESSMENT_STATUS_FILTERS, "Unknown assessment status."),
  eligibility: choice(ELIGIBILITY_FILTERS, "Unknown eligibility status."),
  certificateStatus: choice(LEARNER_CERTIFICATE_FILTERS, "Unknown certificate status."),
  sort: choice(LEARNER_SORTS, "Unknown sort order."),
  page,
  pageSize,
};

/** Report D, summary view: minutes per enrollment and category. */
export const hoursSummaryFields = {
  program: optionalId,
  cohort: optionalId,
  learner,
  category: choice(HOUR_CATEGORY_FILTERS, "Unknown category."),
  sort: choice(HOURS_SUMMARY_SORTS, "Unknown sort order."),
  page,
  pageSize,
};

/** Report D, entries view: one row per hour entry. */
export const hoursEntryFields = {
  program: optionalId,
  cohort: optionalId,
  learner,
  category: choice(HOUR_CATEGORY_FILTERS, "Unknown category."),
  status: choice(HOUR_STATUS_FILTERS, "Unknown approval status."),
  submittedFrom: optionalDate,
  submittedTo: optionalDate,
  approvedFrom: optionalDate,
  approvedTo: optionalDate,
  sort: choice(HOURS_ENTRY_SORTS, "Unknown sort order."),
  page,
  pageSize,
};

/** Report E: certificates (the Stage 11.10 register's filters). */
export const certificateFields = {
  status: choice(CERTIFICATE_STATUS_FILTERS, "Unknown status."),
  program: optionalId,
  learner,
  number: text(REPORT_NUMBER_SEARCH_MAX, "The number search"),
  issuedFrom: optionalDate,
  issuedTo: optionalDate,
  expiresFrom: optionalDate,
  expiresTo: optionalDate,
  sort: choice(CERTIFICATE_SORTS, "Unknown sort order."),
  page,
  pageSize,
};

/**
 * The report date ranges covered by the 10-year limit (design §6): hour entries (submitted,
 * approved) and certificates (issued, expires). The rule itself is in src/lib/date-range.ts.
 */
type Ranges = readonly (readonly [from: string, to: string, name: string])[];
export const ENTRY_RANGES: Ranges = [
  ["submittedFrom", "submittedTo", "submission"],
  ["approvedFrom", "approvedTo", "approval"],
];
export const CERTIFICATE_RANGES: Ranges = [
  ["issuedFrom", "issuedTo", "issue"],
  ["expiresFrom", "expiresTo", "expiry"],
];

type Fields = Record<string, z.ZodType>;

/** The strict schema (unknown parameters or invalid values are refused - nothing is guessed). */
function strictSchema<F extends Fields>(fields: F, ranges: Ranges = []) {
  return z.strictObject(fields).superRefine((value, ctx) => {
    const q = value as Record<string, unknown>;
    for (const [from, to, name] of ranges) {
      // Each end was already checked as a real date by its own field.
      const message = dateRangeError(
        q[from] as string | undefined,
        q[to] as string | undefined,
        name,
      );
      if (message) ctx.addIssue({ code: "custom", path: [to], message });
    }
    if (typeof q.page === "number" && typeof q.pageSize === "number") {
      if ((q.page - 1) * q.pageSize > REPORT_MAX_OFFSET) {
        ctx.addIssue({ code: "custom", path: ["page"], message: "That page is too far." });
      }
    }
  });
}

export const completionQuerySchema = strictSchema(completionFields);
export const cohortQuerySchema = strictSchema(cohortFields);
export const learnerQuerySchema = strictSchema(learnerFields);
export const hoursSummaryQuerySchema = strictSchema(hoursSummaryFields);
export const hoursEntryQuerySchema = strictSchema(hoursEntryFields, ENTRY_RANGES);
export const certificateQuerySchema = strictSchema(certificateFields, CERTIFICATE_RANGES);

export type CompletionQuery = z.output<typeof completionQuerySchema>;
export type CohortQuery = z.output<typeof cohortQuerySchema>;
export type LearnerQuery = z.output<typeof learnerQuerySchema>;
export type HoursSummaryQuery = z.output<typeof hoursSummaryQuerySchema>;
export type HoursEntryQuery = z.output<typeof hoursEntryQuerySchema>;
export type CertificateQuery = z.output<typeof certificateQuerySchema>;

export interface Parsed<Q> {
  query: Q;
  /** field -> message, for every value that was invalid and therefore NOT applied. */
  invalid: Record<string, string>;
}

/**
 * A page's query string (pure). Lenient where the strict schema refuses: an invalid value is
 * NOT applied (that filter is off) and reported on the page, the rest still applies (design §6).
 * A date range with ANY problem - an end that is not a real date, a start after the end, or more
 * than 10 years - is dropped as a WHOLE (never half-applied), with one clear message. A page that
 * is too far goes back to page 1. Unknown parameters (e.g. the other tabs' filters) are ignored.
 */
function parseLenient<Q>(fields: Fields, raw: Record<string, unknown>, ranges: Ranges = []) {
  const first = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const invalid: Record<string, string> = {};
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(fields)) {
    const r = schema.safeParse(first(raw[key]));
    if (r.success) {
      out[key] = r.data;
    } else {
      invalid[key] = r.error.issues[0]?.message ?? "Invalid value.";
      out[key] = schema.safeParse(undefined).data;
    }
  }
  const rawText = (key: string) => {
    const v = first(raw[key]);
    return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
  };
  for (const [from, to, name] of ranges) {
    const message = dateRangeError(rawText(from), rawText(to), name);
    if (!message) continue;
    delete invalid[from];
    delete invalid[to];
    invalid[to] = message;
    out[from] = undefined;
    out[to] = undefined;
  }
  if (typeof out.page === "number" && typeof out.pageSize === "number") {
    if ((out.page - 1) * out.pageSize > REPORT_MAX_OFFSET) {
      invalid.page = "That page is too far.";
      out.page = 1;
    }
  }
  return { query: out as Q, invalid };
}

type Raw = Record<string, unknown>;
export const parseCompletionQuery = (raw: Raw): Parsed<CompletionQuery> =>
  parseLenient(completionFields, raw);
export const parseCohortQuery = (raw: Raw): Parsed<CohortQuery> => parseLenient(cohortFields, raw);
export const parseLearnerQuery = (raw: Raw): Parsed<LearnerQuery> =>
  parseLenient(learnerFields, raw);
export const parseHoursSummaryQuery = (raw: Raw): Parsed<HoursSummaryQuery> =>
  parseLenient(hoursSummaryFields, raw);
export const parseHoursEntryQuery = (raw: Raw): Parsed<HoursEntryQuery> =>
  parseLenient(hoursEntryFields, raw, ENTRY_RANGES);
export const parseCertificateQuery = (raw: Raw): Parsed<CertificateQuery> =>
  parseLenient(certificateFields, raw, CERTIFICATE_RANGES);

/** Which report a page address asks for (unknown -> completion). */
export function parseReportKind(v: unknown): ReportKind {
  const s = Array.isArray(v) ? v[0] : v;
  return (REPORT_KINDS as readonly unknown[]).includes(s) ? (s as ReportKind) : "completion";
}

/** Which hours view a page address asks for (unknown -> summary). */
export function parseHoursView(v: unknown): HoursView {
  const s = Array.isArray(v) ? v[0] : v;
  return (HOURS_VIEWS as readonly unknown[]).includes(s) ? (s as HoursView) : "summary";
}

/**
 * Stage 12.4 - the training hours API query: `view` (summary | entries; default summary) plus the
 * STRICT filters of that view (the same schemas the loaders use). An unknown view, a filter the
 * view does not have (e.g. `status` with the summary view) or any invalid value is refused.
 */
export const hoursQuerySchema = z
  .looseObject({
    view: z.preprocess(
      blankToUndefined,
      z.enum(HOURS_VIEWS, { message: "Unknown view. Use summary or entries." }).default("summary"),
    ),
  })
  .transform((value, ctx) => {
    const { view, ...rest } = value;
    const result =
      view === "entries"
        ? hoursEntryQuerySchema.safeParse(rest)
        : hoursSummaryQuerySchema.safeParse(rest);
    if (!result.success) {
      for (const issue of result.error.issues) {
        ctx.addIssue({
          code: "custom",
          path: issue.path,
          message:
            issue.code === "unrecognized_keys" ? "Unknown fields are not allowed." : issue.message,
        });
      }
      return z.NEVER;
    }
    return view === "entries"
      ? { view, query: result.data as HoursEntryQuery }
      : { view, query: result.data as HoursSummaryQuery };
  });
export type HoursApiQuery =
  { view: "summary"; query: HoursSummaryQuery } | { view: "entries"; query: HoursEntryQuery };

// ------------------------------------------------------------------------------- results

/** One page of a paged report. `total` = all rows matching the filters (0 past the end). */
export interface ReportPage<T, Q> {
  items: T[];
  query: Q;
  total: number;
  hasNext: boolean;
  hasPrevious: boolean;
}

export interface CompletionRow {
  programId: string | null;
  programName: string | null;
  programStatus: string | null;
  totalLearners: number;
  totalEnrollments: number;
  activeEnrollments: number;
  completedEnrollments: number;
  withdrawnEnrollments: number;
  eligibleEnrollments: number;
  eligibleLearners: number;
  certificateHolders: number;
  certificatesValid: number;
  certificatesExpired: number;
  certificatesRevoked: number;
  /** Whole percent of enrollments completed, or null when there are none. */
  completionPercent: number | null;
}

export interface CompletionReport {
  query: CompletionQuery;
  organizationName: string;
  generatedAt: Date | null;
  /** The organization-wide row (already de-duplicated by the database). */
  summary: CompletionRow;
  programs: CompletionRow[];
}

export interface CohortReportItem {
  cohortId: string;
  cohortName: string;
  cohortStatus: string;
  startDate: string | null;
  endDate: string | null;
  programId: string;
  programName: string;
  totalLearners: number;
  activeLearners: number;
  completedLearners: number;
  withdrawnLearners: number;
  requirementsTotal: number;
  /** Average requirements met per learner (database value, e.g. 1.5). */
  avgRequirementsMet: number | null;
  approvedMinutesTotal: number;
  assessmentsRequired: number;
  assessmentPasses: number;
  eligibleLearners: number;
  certificatesValid: number;
  certificatesExpired: number;
  certificatesRevoked: number;
}

export interface LearnerReportItem {
  enrollmentId: string;
  /** null = no longer a member of the organization (shown as "Former member"). */
  learnerName: string | null;
  learnerEmail: string | null;
  programId: string;
  programName: string;
  cohortId: string;
  cohortName: string;
  enrollmentStatus: string;
  enrolledOn: string | null;
  completedOn: string | null;
  withdrawnOn: string | null;
  /** staff / membership_removed / cohort_cancelled (never a free-text note). */
  withdrawalReason: string | null;
  requiredMinutes: number;
  approvedMinutes: number;
  pendingMinutes: number;
  requirementsMet: number;
  requirementsTotal: number;
  assessmentsPassed: number;
  assessmentsRequired: number;
  assessmentStatus: string;
  eligibilityStatus: string;
  certificateNumber: string | null;
  certificateStatus: string;
  certificateExpiresOn: string | null;
}

export interface HoursSummaryItem {
  enrollmentId: string;
  learnerName: string | null;
  learnerEmail: string | null;
  programId: string;
  programName: string;
  cohortId: string;
  cohortName: string;
  category: string;
  submittedMinutes: number;
  approvedMinutes: number;
  pendingMinutes: number;
  rejectedMinutes: number;
  withdrawnMinutes: number;
  revokedMinutes: number;
}

export interface HoursEntryItem {
  hourEntryId: string;
  enrollmentId: string;
  learnerName: string | null;
  learnerEmail: string | null;
  programId: string;
  programName: string;
  cohortId: string;
  cohortName: string;
  activityDate: string;
  category: string;
  minutes: number;
  /** submitted (= pending review) / approved / rejected / withdrawn / revoked. */
  status: string;
  submittedAt: Date | null;
  reviewedAt: Date | null;
  reviewerName: string | null;
  revokedAt: Date | null;
}

export interface CertificateReportItem {
  certificateId: string;
  enrollmentId: string;
  certificateNumber: string;
  /** The register's holder name; null = former member. */
  learnerName: string | null;
  learnerEmail: string | null;
  programId: string;
  programName: string;
  certificateTitle: string;
  issuedOn: string;
  expiresOn: string | null;
  daysRemaining: number | null;
  /** valid / expiring_30 / expiring_60 / expiring_90 / expired / revoked. */
  status: string;
  revokedOn: string | null;
}

export interface MyReportItem {
  enrollmentId: string;
  programName: string;
  cohortName: string;
  enrollmentStatus: string;
  enrolledOn: string | null;
  completedOn: string | null;
  withdrawnOn: string | null;
  requiredMinutes: number;
  approvedMinutes: number;
  pendingMinutes: number;
  requirementsMet: number;
  requirementsTotal: number;
  assessmentsPassed: number;
  assessmentsRequired: number;
  assessmentStatus: string;
  eligibilityStatus: string;
  certificateNumber: string | null;
  certificateStatus: string;
  certificateExpiresOn: string | null;
}

// ------------------------------------------------------------------------------- mapping

type Row = Record<string, unknown>;

/** A whole number from the database (integer, or bigint/numeric as text). null -> 0. */
export function toCount(v: unknown): number {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error("Report: invalid number");
  return n;
}
const toNullableNumber = (v: unknown) => (v === null || v === undefined ? null : toCount(v));
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
/** A DATE column selected as text ("2026-05-01"). Never a JavaScript Date (no timezone shift). */
export function toDateText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new Error("Report: dates must be selected as text");
  }
  return v;
}
const toInstant = (v: unknown) =>
  v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v));

/** Maps one row of app.report_completion (pure; exported for tests). */
export function toCompletionRow(r: Row): CompletionRow {
  return {
    programId: str(r.program_id),
    programName: str(r.program_name),
    programStatus: str(r.program_status),
    totalLearners: toCount(r.total_learners),
    totalEnrollments: toCount(r.total_enrollments),
    activeEnrollments: toCount(r.active_enrollments),
    completedEnrollments: toCount(r.completed_enrollments),
    withdrawnEnrollments: toCount(r.withdrawn_enrollments),
    eligibleEnrollments: toCount(r.eligible_enrollments),
    eligibleLearners: toCount(r.eligible_learners),
    certificateHolders: toCount(r.certificate_holders),
    certificatesValid: toCount(r.certificates_valid),
    certificatesExpired: toCount(r.certificates_expired),
    certificatesRevoked: toCount(r.certificates_revoked),
    completionPercent: toNullableNumber(r.completion_percent),
  };
}

/** The summary row first, then one row per program (pure; exported for tests). */
export function toCompletionReport(rows: readonly Row[], query: CompletionQuery): CompletionReport {
  const summaryRow = rows.find((r) => r.row_kind === "summary");
  if (!summaryRow) throw new Error("Report: the completion summary row is missing");
  return {
    query,
    organizationName: String(summaryRow.organization_name ?? ""),
    generatedAt: toInstant(summaryRow.generated_at),
    summary: toCompletionRow(summaryRow),
    programs: rows.filter((r) => r.row_kind === "program").map(toCompletionRow),
  };
}

export function toCohortItem(r: Row): CohortReportItem {
  return {
    cohortId: String(r.cohort_id),
    cohortName: String(r.cohort_name),
    cohortStatus: String(r.cohort_status),
    startDate: toDateText(r.start_date),
    endDate: toDateText(r.end_date),
    programId: String(r.program_id),
    programName: String(r.program_name),
    totalLearners: toCount(r.total_learners),
    activeLearners: toCount(r.active_learners),
    completedLearners: toCount(r.completed_learners),
    withdrawnLearners: toCount(r.withdrawn_learners),
    requirementsTotal: toCount(r.requirements_total),
    avgRequirementsMet: toNullableNumber(r.avg_requirements_met),
    approvedMinutesTotal: toCount(r.approved_minutes_total),
    assessmentsRequired: toCount(r.assessments_required),
    assessmentPasses: toCount(r.assessment_passes),
    eligibleLearners: toCount(r.eligible_learners),
    certificatesValid: toCount(r.certificates_valid),
    certificatesExpired: toCount(r.certificates_expired),
    certificatesRevoked: toCount(r.certificates_revoked),
  };
}

export function toLearnerItem(r: Row): LearnerReportItem {
  return {
    enrollmentId: String(r.enrollment_id),
    learnerName: str(r.learner_name),
    learnerEmail: str(r.learner_email),
    programId: String(r.program_id),
    programName: String(r.program_name),
    cohortId: String(r.cohort_id),
    cohortName: String(r.cohort_name),
    enrollmentStatus: String(r.enrollment_status),
    enrolledOn: toDateText(r.enrolled_on),
    completedOn: toDateText(r.completed_on),
    withdrawnOn: toDateText(r.withdrawn_on),
    withdrawalReason: str(r.withdrawal_reason),
    requiredMinutes: toCount(r.required_minutes),
    approvedMinutes: toCount(r.approved_minutes),
    pendingMinutes: toCount(r.pending_minutes),
    requirementsMet: toCount(r.requirements_met),
    requirementsTotal: toCount(r.requirements_total),
    assessmentsPassed: toCount(r.assessments_passed),
    assessmentsRequired: toCount(r.assessments_required),
    assessmentStatus: String(r.assessment_status),
    eligibilityStatus: String(r.eligibility_status),
    certificateNumber: str(r.certificate_number),
    certificateStatus: String(r.certificate_status ?? "none"),
    certificateExpiresOn: toDateText(r.certificate_expires_on),
  };
}

export function toHoursSummaryItem(r: Row): HoursSummaryItem {
  return {
    enrollmentId: String(r.enrollment_id),
    learnerName: str(r.learner_name),
    learnerEmail: str(r.learner_email),
    programId: String(r.program_id),
    programName: String(r.program_name),
    cohortId: String(r.cohort_id),
    cohortName: String(r.cohort_name),
    category: String(r.category),
    submittedMinutes: toCount(r.submitted_minutes),
    approvedMinutes: toCount(r.approved_minutes),
    pendingMinutes: toCount(r.pending_minutes),
    rejectedMinutes: toCount(r.rejected_minutes),
    withdrawnMinutes: toCount(r.withdrawn_minutes),
    revokedMinutes: toCount(r.revoked_minutes),
  };
}

export function toHoursEntryItem(r: Row): HoursEntryItem {
  return {
    hourEntryId: String(r.hour_entry_id),
    enrollmentId: String(r.enrollment_id),
    learnerName: str(r.learner_name),
    learnerEmail: str(r.learner_email),
    programId: String(r.program_id),
    programName: String(r.program_name),
    cohortId: String(r.cohort_id),
    cohortName: String(r.cohort_name),
    activityDate: toDateText(r.activity_date) ?? "",
    category: String(r.category),
    minutes: toCount(r.minutes),
    status: String(r.status),
    submittedAt: toInstant(r.submitted_at),
    reviewedAt: toInstant(r.reviewed_at),
    reviewerName: str(r.reviewer_name),
    revokedAt: toInstant(r.revoked_at),
  };
}

export function toCertificateItem(r: Row): CertificateReportItem {
  return {
    certificateId: String(r.certificate_id),
    enrollmentId: String(r.enrollment_id),
    certificateNumber: String(r.certificate_number),
    learnerName: str(r.learner_name),
    learnerEmail: str(r.learner_email),
    programId: String(r.program_id),
    programName: String(r.program_name),
    certificateTitle: String(r.certificate_title),
    issuedOn: toDateText(r.issued_on) ?? "",
    expiresOn: toDateText(r.expires_on),
    daysRemaining: toNullableNumber(r.days_remaining),
    status: String(r.status),
    revokedOn: toDateText(r.revoked_on),
  };
}

export function toMyReportItem(r: Row): MyReportItem {
  return {
    enrollmentId: String(r.enrollment_id),
    programName: String(r.program_name),
    cohortName: String(r.cohort_name),
    enrollmentStatus: String(r.enrollment_status),
    enrolledOn: toDateText(r.enrolled_on),
    completedOn: toDateText(r.completed_on),
    withdrawnOn: toDateText(r.withdrawn_on),
    requiredMinutes: toCount(r.required_minutes),
    approvedMinutes: toCount(r.approved_minutes),
    pendingMinutes: toCount(r.pending_minutes),
    requirementsMet: toCount(r.requirements_met),
    requirementsTotal: toCount(r.requirements_total),
    assessmentsPassed: toCount(r.assessments_passed),
    assessmentsRequired: toCount(r.assessments_required),
    assessmentStatus: String(r.assessment_status),
    eligibilityStatus: String(r.eligibility_status),
    certificateNumber: str(r.certificate_number),
    certificateStatus: String(r.certificate_status ?? "none"),
    certificateExpiresOn: toDateText(r.certificate_expires_on),
  };
}

// ------------------------------------------------------------------------------- errors

export const REPORTS_UNAVAILABLE =
  "Reports are temporarily unavailable. Please try again in a moment.";
export const REPORTS_FORBIDDEN = "Only coordinators, admins and owners can view reports.";
export const MY_REPORT_FORBIDDEN = "Only learners have their own report.";

/** Any failure -> a safe AppError (pure; exported for tests). */
export function reportErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isTemporarilyUnavailable(error)) {
    return new UnavailableError(REPORTS_UNAVAILABLE, { cause: error });
  }
  const db = databaseError(error);
  // The functions repeat the input checks Zod already made (normally unreachable).
  if (db?.code === "22023")
    return new ValidationError("Please check the filters.", { cause: error });
  if (db?.code === "42501") return new ForbiddenError(REPORTS_FORBIDDEN, { cause: error });
  return fromDatabaseError(error) ?? new InternalError(undefined, { cause: error });
}

// ------------------------------------------------------------------------------- loaders

function requireStaff(actor: Actor) {
  if (!hasPermission(actor.role, "reports:view")) throw new ForbiddenError(REPORTS_FORBIDDEN);
}

function validated<Q>(schema: z.ZodType<Q>, query: unknown): Q {
  const parsed = schema.safeParse(query);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? "Please check the filters.");
  }
  return parsed.data;
}

/** One read-only transaction with the verified user and organization as database context. */
async function read<T>(actor: Actor, work: (run: (q: SQL) => Promise<Row[]>) => Promise<T>) {
  try {
    return await withDbContext(
      dbContext(actor),
      (tx) => work(async (q) => (await tx.execute<Row>(q)).rows),
      { accessMode: "read only" },
    );
  } catch (error) {
    throw reportErrorFor(error);
  }
}

/**
 * Stage 12.4 - the paging details of an API response (pure). `total` is the database's count of
 * ALL rows matching the filters (`total_count`), never the length of this page; past the last
 * page the database returns no row and therefore no count (total 0, as the pages show).
 */
export function reportPageMeta(page: ReportPage<unknown, { page: number; pageSize: number }>) {
  return {
    page: page.query.page,
    pageSize: page.query.pageSize,
    total: page.total,
    totalPages: Math.ceil(page.total / page.query.pageSize),
    hasNext: page.hasNext,
    hasPrevious: page.hasPrevious,
  };
}

function paged<T, Q extends { page: number; pageSize: number }>(
  rows: Row[],
  map: (r: Row) => T,
  query: Q,
): ReportPage<T, Q> {
  const total = rows.length > 0 ? toCount(rows[0].total_count) : 0;
  const offset = (query.page - 1) * query.pageSize;
  return {
    items: rows.map(map),
    query,
    total,
    hasNext: offset + rows.length < total,
    hasPrevious: query.page > 1,
  };
}

const offsetOf = (q: { page: number; pageSize: number }) => (q.page - 1) * q.pageSize;

/**
 * The SQL of each staff report (ONE trusted function call). Shared by the dashboard and API
 * loaders below and by the CSV exports (Stage 12.5, src/server/exports/csv-reports.ts), so every
 * reader runs exactly the same function with the same columns - no second report calculation.
 * `q` must already be validated; paging comes from `q.page` / `q.pageSize`.
 */
export const REPORT_SQL = {
  completion: (orgId: string, q: CompletionQuery) =>
    sql`SELECT * FROM app.report_completion(${orgId}::uuid, ${q.program ?? null}::uuid,
          ${q.cohort ?? null}::uuid)`,
  cohorts: (orgId: string, q: CohortQuery) =>
    sql`SELECT r.cohort_id, r.cohort_name, r.cohort_status, r.start_date::text AS start_date,
               r.end_date::text AS end_date, r.program_id, r.program_name, r.total_learners,
               r.active_learners, r.completed_learners, r.withdrawn_learners,
               r.requirements_total, r.avg_requirements_met, r.approved_minutes_total,
               r.assessments_required, r.assessment_passes, r.eligible_learners,
               r.certificates_valid, r.certificates_expired, r.certificates_revoked,
               r.total_count
          FROM app.report_cohorts(${orgId}::uuid, ${q.program ?? null}::uuid,
                 ${q.cohort ?? null}::uuid, ${q.cohortStatus}::text, ${q.sort}::text,
                 ${q.pageSize}::integer, ${offsetOf(q)}::integer) r`,
  learners: (orgId: string, q: LearnerQuery) =>
    sql`SELECT r.enrollment_id, r.learner_name, r.learner_email, r.program_id, r.program_name,
               r.cohort_id, r.cohort_name, r.enrollment_status,
               r.enrolled_on::text AS enrolled_on, r.completed_on::text AS completed_on,
               r.withdrawn_on::text AS withdrawn_on, r.withdrawal_reason, r.required_minutes,
               r.approved_minutes, r.pending_minutes, r.requirements_met,
               r.requirements_total, r.assessments_passed, r.assessments_required,
               r.assessment_status, r.eligibility_status, r.certificate_number,
               r.certificate_status, r.certificate_expires_on::text AS certificate_expires_on,
               r.total_count
          FROM app.report_learners(${orgId}::uuid, ${q.program ?? null}::uuid,
                 ${q.cohort ?? null}::uuid, ${q.learner ?? null}::text,
                 ${q.enrollmentStatus}::text, ${q.assessmentStatus}::text,
                 ${q.eligibility}::text, ${q.certificateStatus}::text, ${q.sort}::text,
                 ${q.pageSize}::integer, ${offsetOf(q)}::integer) r`,
  hoursSummary: (orgId: string, q: HoursSummaryQuery) =>
    sql`SELECT * FROM app.report_hours_summary(${orgId}::uuid,
          ${q.program ?? null}::uuid, ${q.cohort ?? null}::uuid, ${q.learner ?? null}::text,
          ${q.category}::text, ${q.sort}::text, ${q.pageSize}::integer,
          ${offsetOf(q)}::integer)`,
  hoursEntries: (orgId: string, q: HoursEntryQuery) =>
    sql`SELECT r.hour_entry_id, r.enrollment_id, r.learner_name, r.learner_email, r.program_id,
               r.program_name, r.cohort_id, r.cohort_name,
               r.activity_date::text AS activity_date, r.category, r.minutes, r.status,
               r.submitted_at, r.reviewed_at, r.reviewer_name, r.revoked_at, r.total_count
          FROM app.report_hours_entries(${orgId}::uuid, ${q.program ?? null}::uuid,
                 ${q.cohort ?? null}::uuid, ${q.learner ?? null}::text, ${q.category}::text,
                 ${q.status}::text, ${q.submittedFrom ?? null}::date,
                 ${q.submittedTo ?? null}::date, ${q.approvedFrom ?? null}::date,
                 ${q.approvedTo ?? null}::date, ${q.sort}::text, ${q.pageSize}::integer,
                 ${offsetOf(q)}::integer) r`,
  certificates: (orgId: string, q: CertificateQuery) =>
    sql`SELECT r.certificate_id, r.enrollment_id, r.certificate_number, r.learner_name,
               r.learner_email, r.program_id, r.program_name, r.certificate_title,
               r.issued_on::text AS issued_on, r.expires_on::text AS expires_on,
               r.days_remaining, r.status, r.revoked_on::text AS revoked_on, r.total_count
          FROM app.report_certificates(${orgId}::uuid, ${q.status}::text,
                 ${q.program ?? null}::uuid, ${q.learner ?? null}::text,
                 ${q.number ?? null}::text, ${q.issuedFrom ?? null}::date,
                 ${q.issuedTo ?? null}::date, ${q.expiresFrom ?? null}::date,
                 ${q.expiresTo ?? null}::date, ${q.sort}::text, ${q.pageSize}::integer,
                 ${offsetOf(q)}::integer) r`,
} as const;

/** Report A: organization completion (owner/admin/coordinator). */
export async function getCompletionReport(
  actor: Actor,
  query: CompletionQuery,
): Promise<CompletionReport> {
  requireStaff(actor);
  const q = validated(completionQuerySchema, query);
  return read(actor, async (run) =>
    toCompletionReport(await run(REPORT_SQL.completion(actor.org.id, q)), q),
  );
}

/** Report B: one page of cohorts. */
export async function getCohortReport(
  actor: Actor,
  query: CohortQuery,
): Promise<ReportPage<CohortReportItem, CohortQuery>> {
  requireStaff(actor);
  const q = validated(cohortQuerySchema, query);
  return read(actor, async (run) =>
    paged(await run(REPORT_SQL.cohorts(actor.org.id, q)), toCohortItem, q),
  );
}

/** Report C: one page of learner progress (eligibility decided by the database). */
export async function getLearnerReport(
  actor: Actor,
  query: LearnerQuery,
): Promise<ReportPage<LearnerReportItem, LearnerQuery>> {
  requireStaff(actor);
  const q = validated(learnerQuerySchema, query);
  return read(actor, async (run) =>
    paged(await run(REPORT_SQL.learners(actor.org.id, q)), toLearnerItem, q),
  );
}

/** Report D (summary view): minutes per enrollment and category, by ledger status. */
export async function getHoursSummaryReport(
  actor: Actor,
  query: HoursSummaryQuery,
): Promise<ReportPage<HoursSummaryItem, HoursSummaryQuery>> {
  requireStaff(actor);
  const q = validated(hoursSummaryQuerySchema, query);
  return read(actor, async (run) =>
    paged(await run(REPORT_SQL.hoursSummary(actor.org.id, q)), toHoursSummaryItem, q),
  );
}

/** Report D (entries view): one row per hour entry with its own status. */
export async function getHoursEntryReport(
  actor: Actor,
  query: HoursEntryQuery,
): Promise<ReportPage<HoursEntryItem, HoursEntryQuery>> {
  requireStaff(actor);
  const q = validated(hoursEntryQuerySchema, query);
  return read(actor, async (run) =>
    paged(await run(REPORT_SQL.hoursEntries(actor.org.id, q)), toHoursEntryItem, q),
  );
}

/** Report E: one page of certificates (states computed by the database's clock). */
export async function getCertificateReport(
  actor: Actor,
  query: CertificateQuery,
): Promise<ReportPage<CertificateReportItem, CertificateQuery>> {
  requireStaff(actor);
  const q = validated(certificateQuerySchema, query);
  return read(actor, async (run) =>
    paged(await run(REPORT_SQL.certificates(actor.org.id, q)), toCertificateItem, q),
  );
}

/**
 * The signed-in learner's OWN report (records:view-own), newest enrollment first. There is no
 * learner or enrollment parameter at all: the database selects by the session user.
 */
export async function getMyReport(actor: Actor): Promise<MyReportItem[]> {
  if (!hasPermission(actor.role, "records:view-own")) throw new ForbiddenError(MY_REPORT_FORBIDDEN);
  return read(actor, async (run) =>
    (
      await run(
        sql`SELECT r.enrollment_id, r.program_id, r.program_name, r.cohort_id, r.cohort_name,
                   r.enrollment_status, r.enrolled_on::text AS enrolled_on,
                   r.completed_on::text AS completed_on, r.withdrawn_on::text AS withdrawn_on,
                   r.required_minutes, r.approved_minutes, r.pending_minutes, r.requirements_met,
                   r.requirements_total, r.assessments_passed, r.assessments_required,
                   r.assessment_status, r.eligibility_status, r.certificate_number,
                   r.certificate_status, r.certificate_expires_on::text AS certificate_expires_on
              FROM app.my_report(${actor.org.id}::uuid) r`,
      )
    ).map(toMyReportItem),
  );
}
