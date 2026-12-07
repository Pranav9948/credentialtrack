import {
  type HoursView,
  type ReportKind,
  parseCertificateQuery,
  parseCohortQuery,
  parseCompletionQuery,
  parseHoursEntryQuery,
  parseHoursSummaryQuery,
  parseLearnerQuery,
} from "@/server/training/reports";
import type { DisplayState } from "./certificate-format";
import { HOUR_CATEGORY_LABELS } from "./hours-format";

/**
 * Reporting dashboard wording and links (Stage 12.3). Pure: labels, addresses that keep the
 * filters, the "active filters" list and the range text. No decisions about the data - every
 * status shown here was computed by PostgreSQL (drizzle/0035).
 */

/** The report tabs, in order. Each tab has its own address (`?report=`). */
export const REPORT_TABS: readonly { kind: ReportKind; label: string }[] = [
  { kind: "completion", label: "Completion" },
  { kind: "cohorts", label: "Cohorts" },
  { kind: "learners", label: "Learner progress" },
  { kind: "hours", label: "Training hours" },
  { kind: "certificates", label: "Certificates" },
];

export const HOURS_VIEW_LABELS: Record<HoursView, string> = {
  summary: "Summary by learner and category",
  entries: "Individual entries",
};

// ------------------------------------------------------------------------------- labels

export const COHORT_STATUS_LABELS: Record<string, string> = {
  all: "All statuses",
  planned: "Planned",
  active: "Active",
  completed: "Completed",
  cancelled: "Cancelled",
};
export const ENROLLMENT_STATUS_LABELS: Record<string, string> = {
  all: "All statuses",
  active: "Active",
  completed: "Completed",
  withdrawn: "Withdrawn",
};
export const ASSESSMENT_STATUS_LABELS: Record<string, string> = {
  all: "All",
  none_required: "None required",
  passed_all: "All passed",
  in_progress: "Not all passed yet",
};
export const ELIGIBILITY_LABELS: Record<string, string> = {
  all: "All",
  eligible: "Eligible",
  requirements_not_met: "Requirements not met",
  withdrawn: "Withdrawn",
  no_requirements: "No requirements set",
};
export const LEARNER_CERTIFICATE_LABELS: Record<string, string> = {
  all: "All",
  none: "No certificate",
  valid: "Valid",
  expired: "Expired",
  revoked: "Revoked",
};
/** "submitted" is waiting for review - it is NEVER shown as approved. */
export const HOUR_STATUS_LABELS: Record<string, string> = {
  all: "All statuses",
  submitted: "Pending review",
  approved: "Approved",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  revoked: "Approval revoked",
};
export const HOUR_CATEGORY_FILTER_LABELS: Record<string, string> = {
  all: "All categories",
  ...HOUR_CATEGORY_LABELS,
};
export const CERTIFICATE_STATUS_LABELS: Record<string, string> = {
  all: "All",
  valid: "Valid",
  expiring_90: "Expiring within 90 days",
  expiring_60: "Expiring within 60 days",
  expiring_30: "Expiring within 30 days",
  expired: "Expired",
  revoked: "Revoked",
  no_expiry: "No expiry date",
};
export const WITHDRAWAL_REASON_LABELS: Record<string, string> = {
  staff: "Withdrawn by staff",
  membership_removed: "Removed from the organization",
  cohort_cancelled: "Cohort cancelled",
};

export const COHORT_SORT_LABELS: Record<string, string> = {
  start_desc: "Start date (newest first)",
  name_asc: "Cohort name",
  program_asc: "Program",
};
export const LEARNER_SORT_LABELS: Record<string, string> = {
  learner_asc: "Learner name",
  program_asc: "Program",
  enrolled_desc: "Enrollment date (newest first)",
  eligibility_asc: "Eligibility",
};
export const HOURS_SUMMARY_SORT_LABELS: Record<string, string> = {
  learner_asc: "Learner name",
  program_asc: "Program",
  approved_desc: "Approved hours (most first)",
};
export const HOURS_ENTRY_SORT_LABELS: Record<string, string> = {
  activity_desc: "Activity date (newest first)",
  submitted_desc: "Submitted (newest first)",
  learner_asc: "Learner name",
};
export const CERTIFICATE_SORT_LABELS: Record<string, string> = {
  issued_desc: "Issued (newest first)",
  issued_asc: "Issued (oldest first)",
  expiry_asc: "Expiry date (soonest first)",
  number_asc: "Certificate number",
  holder_asc: "Holder name",
};

/** A label map as `<option>`s, in its own order. */
export const optionsOf = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));

/** The report status of a certificate as one of the four shared display states. */
export function certificateDisplayState(status: string): DisplayState {
  if (status.startsWith("expiring_")) return "expiring_soon";
  if (status === "expired" || status === "revoked") return status;
  return "valid";
}

/** "Former member" for a learner who left the organization (the database returns no name). */
export const learnerLabel = (name: string | null) => name || "Former member";

// ------------------------------------------------------------------------------- addresses

/** Which filters (and paging) each report reads, and their defaults. */
export type ReportScreen = ReportKind | "hours-entries";

export const REPORT_DEFAULTS: Record<ReportScreen, Record<string, unknown>> = {
  completion: parseCompletionQuery({}).query,
  cohorts: parseCohortQuery({}).query,
  learners: parseLearnerQuery({}).query,
  hours: parseHoursSummaryQuery({}).query,
  "hours-entries": parseHoursEntryQuery({}).query,
  certificates: parseCertificateQuery({}).query,
};

export const screenOf = (kind: ReportKind, view: HoursView): ReportScreen =>
  kind === "hours" && view === "entries" ? "hours-entries" : kind;

/**
 * Address of a report screen with these values (pure). Only non-default values are written, so
 * the plain address is the default view. Filters changes should pass `page: undefined` (the
 * form does that by itself: it has no page field), so a new filter always starts on page 1.
 */
export function reportHref(
  slug: string,
  screen: ReportScreen,
  values: Record<string, unknown> = {},
): string {
  const params = new URLSearchParams();
  const kind: ReportKind = screen === "hours-entries" ? "hours" : screen;
  if (kind !== "completion") params.set("report", kind);
  if (screen === "hours-entries") params.set("view", "entries");
  const defaults = REPORT_DEFAULTS[screen];
  for (const key of Object.keys(defaults)) {
    const value = values[key];
    if (value === undefined || value === null || value === "") continue;
    if (value === defaults[key]) continue;
    params.set(key, String(value));
  }
  const s = params.toString();
  return `/org/${encodeURIComponent(slug)}/reports${s ? `?${s}` : ""}`;
}

/**
 * A tab's address. Program and cohort travel with you between tabs (where the report supports
 * them); everything else (statuses, sorting, page) starts fresh.
 */
export function tabHref(
  slug: string,
  kind: ReportKind,
  shared: { program?: string; cohort?: string },
): string {
  const values: Record<string, unknown> = { program: shared.program };
  if (kind !== "certificates") values.cohort = shared.cohort;
  return reportHref(slug, kind, values);
}

// ------------------------------------------------------------------------------- active filters

const FIELD_LABELS: Record<string, string> = {
  program: "Program",
  cohort: "Cohort",
  learner: "Learner",
  cohortStatus: "Cohort status",
  enrollmentStatus: "Enrollment status",
  assessmentStatus: "Assessments",
  eligibility: "Eligibility",
  certificateStatus: "Certificate",
  category: "Category",
  number: "Certificate number",
  submittedFrom: "Submitted from",
  submittedTo: "Submitted to",
  approvedFrom: "Approved from",
  approvedTo: "Approved to",
  issuedFrom: "Issued from",
  issuedTo: "Issued to",
  expiresFrom: "Expires from",
  expiresTo: "Expires to",
};

const VALUE_LABELS: Partial<Record<ReportScreen, Record<string, Record<string, string>>>> = {
  cohorts: { cohortStatus: COHORT_STATUS_LABELS },
  learners: {
    enrollmentStatus: ENROLLMENT_STATUS_LABELS,
    assessmentStatus: ASSESSMENT_STATUS_LABELS,
    eligibility: ELIGIBILITY_LABELS,
    certificateStatus: LEARNER_CERTIFICATE_LABELS,
  },
  hours: { category: HOUR_CATEGORY_FILTER_LABELS },
  "hours-entries": { category: HOUR_CATEGORY_FILTER_LABELS, status: HOUR_STATUS_LABELS },
  certificates: { status: CERTIFICATE_STATUS_LABELS },
};

const NOT_FILTERS = new Set(["sort", "page", "pageSize"]);

/** "status" means approval status for hour entries and certificate status for certificates. */
function fieldLabel(screen: ReportScreen, key: string): string {
  if (key === "status")
    return screen === "hours-entries" ? "Approval status" : "Certificate status";
  return FIELD_LABELS[key] ?? key;
}

export interface ActiveFilter {
  key: string;
  label: string;
  value: string;
  /** The same view without this filter (back to page 1). */
  removeHref: string;
}

/**
 * The filters in effect, for the "Active filters" line (pure). Program and cohort ids are shown
 * by name when known (from the option lists), else as "(not found)".
 */
export function activeFilters(
  slug: string,
  screen: ReportScreen,
  query: Record<string, unknown>,
  names: { programs?: ReadonlyMap<string, string>; cohorts?: ReadonlyMap<string, string> } = {},
): ActiveFilter[] {
  const defaults = REPORT_DEFAULTS[screen];
  const out: ActiveFilter[] = [];
  for (const key of Object.keys(defaults)) {
    if (NOT_FILTERS.has(key)) continue;
    const value = query[key];
    if (value === undefined || value === null || value === "" || value === defaults[key]) continue;
    const raw = String(value);
    let shown = VALUE_LABELS[screen]?.[key]?.[raw] ?? raw;
    if (key === "program") shown = names.programs?.get(raw) ?? "(not found)";
    if (key === "cohort") shown = names.cohorts?.get(raw) ?? "(not found)";
    out.push({
      key,
      label: fieldLabel(screen, key),
      value: shown,
      removeHref: reportHref(slug, screen, { ...query, [key]: undefined, page: undefined }),
    });
  }
  return out;
}

/** The same view with every filter removed (sorting and page size kept, page 1). */
export function clearFiltersHref(
  slug: string,
  screen: ReportScreen,
  query: Record<string, unknown>,
): string {
  return reportHref(slug, screen, { sort: query.sort, pageSize: query.pageSize });
}

// ------------------------------------------------------------------------------- text

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * "Showing 26–50 of 120 learners" (pure). `total` is the database's count of ALL matching rows,
 * never the number on this page.
 */
export function rangeText(
  page: number,
  pageSize: number,
  shown: number,
  total: number,
  [one, many]: readonly [string, string],
): string {
  if (total === 0 || shown === 0) return `${plural(total, one, many)} match`;
  const from = (page - 1) * pageSize + 1;
  return `Showing ${from}–${from + shown - 1} of ${plural(total, one, many)}`;
}

/** Empty-state text of a paged report (pure). */
export function emptyText(page: number, filtered: boolean, nothing: string): string {
  if (page > 1) return "There is nothing on this page. Go back to the first page.";
  if (filtered) return "Nothing matches these filters. Change or clear the filters.";
  return nothing;
}

/** "75%" or "—" when there is nothing to divide. */
export const percentText = (n: number | null) => (n === null ? "—" : `${n}%`);

/** 1.5 -> "1.5", 2 -> "2", null -> "—". */
export const averageText = (n: number | null) =>
  n === null ? "—" : String(Math.round(n * 10) / 10);
