import Link from "next/link";
import type {
  CertificateQuery,
  CertificateReportItem,
  CohortQuery,
  CohortReportItem,
  CompletionReport,
  CompletionRow,
  HoursEntryItem,
  HoursEntryQuery,
  HoursSummaryItem,
  HoursSummaryQuery,
  LearnerQuery,
  LearnerReportItem,
  MyReportItem,
  ReportPage,
} from "@/server/training/reports";
import { REPORT_LEARNER_SEARCH_MAX, REPORT_NUMBER_SEARCH_MAX } from "@/server/training/reports";
import { StateBadge } from "./certificate-ui";
import { DateRangeFields } from "./date-range-fields";
import { formatMinutes } from "./format";
import {
  ASSESSMENT_STATUS_LABELS,
  CERTIFICATE_SORT_LABELS,
  CERTIFICATE_STATUS_LABELS,
  COHORT_SORT_LABELS,
  COHORT_STATUS_LABELS,
  ELIGIBILITY_LABELS,
  ENROLLMENT_STATUS_LABELS,
  HOURS_ENTRY_SORT_LABELS,
  HOURS_SUMMARY_SORT_LABELS,
  HOURS_VIEW_LABELS,
  HOUR_CATEGORY_FILTER_LABELS,
  HOUR_STATUS_LABELS,
  LEARNER_CERTIFICATE_LABELS,
  LEARNER_SORT_LABELS,
  type ReportScreen,
  WITHDRAWAL_REASON_LABELS,
  activeFilters,
  averageText,
  certificateDisplayState,
  clearFiltersHref,
  emptyText,
  learnerLabel,
  optionsOf,
  percentText,
  rangeText,
  reportHref,
} from "./report-format";
import {
  ActiveFilters,
  type Column,
  ELIGIBILITY_TONES,
  EmptyReport,
  FilterForm,
  HOUR_STATUS_TONES,
  InvalidFilters,
  PAGE_SIZE_OPTIONS,
  Pagination,
  Pill,
  ReportTable,
  SelectFilter,
  SummaryCards,
  TextFilter,
  ViewSwitch,
} from "./report-ui";
import { Section, formatDate } from "./ui";

/**
 * The report screens (Stage 12.3), server-rendered from data the page already loaded (one
 * database function call per screen). Learner emails appear only here - these screens are for
 * staff with reports:view. Never shown: notes, void or revocation reasons, verification codes.
 */

export interface ProgramOption {
  id: string;
  name: string;
  archived: boolean;
}
export interface CohortOption {
  id: string;
  name: string;
  programId: string;
  programName: string;
}

export interface FilterOptions {
  programs: readonly ProgramOption[];
  cohorts: readonly CohortOption[];
}

interface ScreenProps<D> {
  slug: string;
  data: D;
  invalid: Record<string, string>;
  options: FilterOptions;
}

const names = (options: FilterOptions) => ({
  programs: new Map(options.programs.map((p) => [p.id, p.name])),
  cohorts: new Map(options.cohorts.map((c) => [c.id, c.name])),
});

const reportsAction = (slug: string) => `/org/${encodeURIComponent(slug)}/reports`;

function ProgramSelect({ value, options }: { value?: string; options: FilterOptions }) {
  return (
    <SelectFilter
      label="Program"
      name="program"
      value={value ?? ""}
      options={[
        { value: "", label: "All programs" },
        ...options.programs.map((p) => ({
          value: p.id,
          label: `${p.name}${p.archived ? " (archived)" : ""}`,
        })),
      ]}
    />
  );
}

/** Cohorts of the selected program (or all cohorts when no program is selected). */
function CohortSelect({
  value,
  program,
  options,
}: {
  value?: string;
  program?: string;
  options: FilterOptions;
}) {
  const list = program ? options.cohorts.filter((c) => c.programId === program) : options.cohorts;
  return (
    <SelectFilter
      label="Cohort"
      name="cohort"
      value={value ?? ""}
      options={[
        { value: "", label: "All cohorts" },
        ...list.map((c) => ({
          value: c.id,
          label: program ? c.name : `${c.name} · ${c.programName}`,
        })),
      ]}
    />
  );
}

function SortAndSize({
  sort,
  pageSize,
  labels,
}: {
  sort: string;
  pageSize: number;
  labels: Record<string, string>;
}) {
  return (
    <>
      <SelectFilter label="Sort by" name="sort" value={sort} options={optionsOf(labels)} />
      <SelectFilter
        label="Per page"
        name="pageSize"
        value={String(pageSize)}
        options={PAGE_SIZE_OPTIONS}
      />
    </>
  );
}

/** Filters in effect + invalid values, shared by every screen. */
function FilterStatus({
  slug,
  screen,
  query,
  invalid,
  options,
}: {
  slug: string;
  screen: ReportScreen;
  query: Record<string, unknown>;
  invalid: Record<string, string>;
  options: FilterOptions;
}) {
  return (
    <>
      <InvalidFilters messages={Object.values(invalid)} />
      <ActiveFilters
        filters={activeFilters(slug, screen, query, names(options))}
        clearHref={clearFiltersHref(slug, screen, query)}
      />
    </>
  );
}

/** Name and (staff-only) email of a learner; a former member has neither. */
function LearnerCell({ name, email }: { name: string | null; email: string | null }) {
  return (
    <span className="flex flex-col">
      <span className={name ? "font-medium" : "text-zinc-500 italic"}>{learnerLabel(name)}</span>
      {email && <span className="text-xs break-all text-zinc-600 dark:text-zinc-400">{email}</span>}
    </span>
  );
}

function ProgramCohortCell({ program, cohort }: { program: string; cohort: string }) {
  return (
    <span className="flex flex-col">
      <span>{program}</span>
      <span className="text-xs text-zinc-600 dark:text-zinc-400">{cohort}</span>
    </span>
  );
}

const pagedHref =
  (slug: string, screen: ReportScreen, query: Record<string, unknown>) => (page: number) =>
    reportHref(slug, screen, { ...query, page });

function PagedResult<T, Q extends { page: number; pageSize: number }>({
  slug,
  screen,
  data,
  filtered,
  noun,
  nothing,
  caption,
  columns,
  rowKey,
}: {
  slug: string;
  screen: ReportScreen;
  data: ReportPage<T, Q>;
  filtered: boolean;
  noun: readonly [string, string];
  nothing: string;
  caption: string;
  columns: readonly Column<T>[];
  rowKey: (row: T) => string;
}) {
  const q = data.query;
  return (
    <section aria-label={caption} className="flex flex-col gap-3">
      <p className="text-sm text-zinc-600 dark:text-zinc-400" aria-live="polite">
        {rangeText(q.page, q.pageSize, data.items.length, data.total, noun)}
      </p>
      {data.items.length === 0 ? (
        <EmptyReport>{emptyText(q.page, filtered, nothing)}</EmptyReport>
      ) : (
        <ReportTable caption={caption} columns={columns} rows={data.items} rowKey={rowKey} />
      )}
      <Pagination
        page={q.page}
        pageSize={q.pageSize}
        total={data.total}
        hasNext={data.hasNext}
        href={pagedHref(slug, screen, q as unknown as Record<string, unknown>)}
      />
    </section>
  );
}

const isFiltered = (slug: string, screen: ReportScreen, query: Record<string, unknown>) =>
  activeFilters(slug, screen, query).length > 0;

// ------------------------------------------------------------------------- A. completion

const completionColumns: readonly Column<CompletionRow>[] = [
  {
    key: "program",
    header: "Program",
    cell: (r) => (
      <span>
        {r.programName}
        {r.programStatus === "archived" && <span className="text-zinc-500"> (archived)</span>}
      </span>
    ),
  },
  { key: "learners", header: "Learners", numeric: true, cell: (r) => r.totalLearners },
  { key: "enrollments", header: "Enrollments", numeric: true, cell: (r) => r.totalEnrollments },
  { key: "active", header: "Active", numeric: true, cell: (r) => r.activeEnrollments },
  { key: "completed", header: "Completed", numeric: true, cell: (r) => r.completedEnrollments },
  { key: "withdrawn", header: "Withdrawn", numeric: true, cell: (r) => r.withdrawnEnrollments },
  {
    key: "rate",
    header: "Completion rate",
    numeric: true,
    cell: (r) => percentText(r.completionPercent),
  },
  { key: "eligible", header: "Eligible", numeric: true, cell: (r) => r.eligibleEnrollments },
  {
    key: "certs",
    header: "Certificates (valid / expired / revoked)",
    numeric: true,
    cell: (r) => `${r.certificatesValid} / ${r.certificatesExpired} / ${r.certificatesRevoked}`,
  },
];

export function CompletionScreen({ slug, data, invalid, options }: ScreenProps<CompletionReport>) {
  const s = data.summary;
  const query = data.query as Record<string, unknown>;
  return (
    <div className="flex flex-col gap-6">
      <Section title="Filters">
        <FilterForm
          action={reportsAction(slug)}
          hidden={{}}
          clearHref={clearFiltersHref(slug, "completion", query)}
        >
          <ProgramSelect value={data.query.program} options={options} />
          <CohortSelect value={data.query.cohort} program={data.query.program} options={options} />
        </FilterForm>
        <FilterStatus
          slug={slug}
          screen="completion"
          query={query}
          invalid={invalid}
          options={options}
        />
      </Section>
      <SummaryCards
        title="Completion summary"
        items={[
          { label: "Learners", value: s.totalLearners, hint: "Each person counted once" },
          { label: "Enrollments", value: s.totalEnrollments },
          { label: "Active", value: s.activeEnrollments },
          { label: "Completed", value: s.completedEnrollments },
          { label: "Withdrawn", value: s.withdrawnEnrollments },
          {
            label: "Completion rate",
            value: percentText(s.completionPercent),
            hint: "Completed ÷ enrollments",
          },
          {
            label: "Eligible enrollments",
            value: s.eligibleEnrollments,
            hint: `${s.eligibleLearners} ${s.eligibleLearners === 1 ? "learner" : "learners"}`,
          },
          { label: "Certificate holders", value: s.certificateHolders },
          { label: "Valid certificates", value: s.certificatesValid },
          { label: "Expired certificates", value: s.certificatesExpired },
          { label: "Revoked certificates", value: s.certificatesRevoked },
        ]}
      />
      <p className="text-xs text-zinc-500">
        Totals for {data.organizationName}
        {data.query.program || data.query.cohort ? " (filtered)" : ""}, calculated by the database
        {data.generatedAt
          ? ` at ${data.generatedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`
          : ""}
        . Eligibility uses the same rules as certificate issuing.
      </p>
      <Section title="By program">
        {data.programs.length === 0 ? (
          <EmptyReport>
            {data.query.program || data.query.cohort
              ? "Nothing matches these filters. Change or clear the filters."
              : "No programs have been created in this organization yet."}
          </EmptyReport>
        ) : (
          <ReportTable
            caption="Completion by program"
            columns={completionColumns}
            rows={data.programs}
            rowKey={(r) => r.programId ?? "?"}
          />
        )}
      </Section>
    </div>
  );
}

// ------------------------------------------------------------------------- B. cohorts

const cohortColumns: readonly Column<CohortReportItem>[] = [
  {
    key: "cohort",
    header: "Cohort",
    cell: (r) => (
      <span className="flex flex-col gap-1">
        <span className="font-medium">{r.cohortName}</span>
        <Pill tone="neutral">{COHORT_STATUS_LABELS[r.cohortStatus] ?? r.cohortStatus}</Pill>
      </span>
    ),
  },
  { key: "program", header: "Program", cell: (r) => r.programName },
  {
    key: "dates",
    header: "Dates",
    cell: (r) => `${r.startDate ?? "—"} to ${r.endDate ?? "—"}`,
  },
  {
    key: "learners",
    header: "Learners (active / completed / withdrawn)",
    numeric: true,
    cell: (r) =>
      `${r.totalLearners} (${r.activeLearners} / ${r.completedLearners} / ${r.withdrawnLearners})`,
  },
  {
    key: "reqs",
    header: "Avg. requirements met",
    numeric: true,
    cell: (r) => `${averageText(r.avgRequirementsMet)} of ${r.requirementsTotal}`,
  },
  {
    key: "hours",
    header: "Approved hours",
    numeric: true,
    cell: (r) => formatMinutes(r.approvedMinutesTotal),
  },
  {
    key: "assess",
    header: "Assessment passes",
    numeric: true,
    cell: (r) => `${r.assessmentPasses} (${r.assessmentsRequired} required each)`,
  },
  { key: "eligible", header: "Eligible", numeric: true, cell: (r) => r.eligibleLearners },
  {
    key: "certs",
    header: "Certificates (valid / expired / revoked)",
    numeric: true,
    cell: (r) => `${r.certificatesValid} / ${r.certificatesExpired} / ${r.certificatesRevoked}`,
  },
];

export function CohortsScreen({
  slug,
  data,
  invalid,
  options,
}: ScreenProps<ReportPage<CohortReportItem, CohortQuery>>) {
  const q = data.query;
  const query = q as unknown as Record<string, unknown>;
  return (
    <div className="flex flex-col gap-6">
      <Section title="Filters">
        <FilterForm
          action={reportsAction(slug)}
          hidden={{ report: "cohorts" }}
          clearHref={clearFiltersHref(slug, "cohorts", query)}
        >
          <ProgramSelect value={q.program} options={options} />
          <CohortSelect value={q.cohort} program={q.program} options={options} />
          <SelectFilter
            label="Cohort status"
            name="cohortStatus"
            value={q.cohortStatus}
            options={optionsOf(COHORT_STATUS_LABELS)}
          />
          <SortAndSize sort={q.sort} pageSize={q.pageSize} labels={COHORT_SORT_LABELS} />
        </FilterForm>
        <FilterStatus
          slug={slug}
          screen="cohorts"
          query={query}
          invalid={invalid}
          options={options}
        />
      </Section>
      <SummaryCards
        title="Cohort summary"
        items={[{ label: "Cohorts matching the filters", value: data.total }]}
      />
      <PagedResult
        slug={slug}
        screen="cohorts"
        data={data}
        filtered={isFiltered(slug, "cohorts", query)}
        noun={["cohort", "cohorts"]}
        nothing="No cohorts have been created in this organization yet."
        caption="Cohort report"
        columns={cohortColumns}
        rowKey={(r) => r.cohortId}
      />
      <p className="text-xs text-zinc-500">
        Withdrawn learners are not included in the averages, hours, assessment passes or eligibility
        figures.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------------- C. learners

const learnerColumns = (slug: string): readonly Column<LearnerReportItem>[] => [
  {
    key: "learner",
    header: "Learner",
    cell: (r) => <LearnerCell name={r.learnerName} email={r.learnerEmail} />,
  },
  {
    key: "program",
    header: "Program / cohort",
    cell: (r) => <ProgramCohortCell program={r.programName} cohort={r.cohortName} />,
  },
  {
    key: "status",
    header: "Enrollment",
    cell: (r) => (
      <span className="flex flex-col">
        <span>{ENROLLMENT_STATUS_LABELS[r.enrollmentStatus] ?? r.enrollmentStatus}</span>
        <span className="text-xs text-zinc-600 dark:text-zinc-400">
          Enrolled {r.enrolledOn ?? "—"}
          {r.completedOn ? ` · Completed ${r.completedOn}` : ""}
          {r.withdrawnOn ? ` · Withdrawn ${r.withdrawnOn}` : ""}
          {r.withdrawalReason
            ? ` (${WITHDRAWAL_REASON_LABELS[r.withdrawalReason] ?? r.withdrawalReason})`
            : ""}
        </span>
      </span>
    ),
  },
  {
    key: "hours",
    header: "Approved hours",
    cell: (r) => (
      <span className="flex flex-col">
        <span className="tabular-nums">
          {formatMinutes(r.approvedMinutes)}
          {r.requiredMinutes > 0 ? ` of ${formatMinutes(r.requiredMinutes)}` : ""}
        </span>
        {r.pendingMinutes > 0 && (
          <span className="text-xs text-zinc-600 dark:text-zinc-400">
            + {formatMinutes(r.pendingMinutes)} pending review (not counted)
          </span>
        )}
      </span>
    ),
  },
  {
    key: "reqs",
    header: "Requirements met",
    numeric: true,
    cell: (r) => `${r.requirementsMet} of ${r.requirementsTotal}`,
  },
  {
    key: "assess",
    header: "Assessments",
    cell: (r) => (
      <span className="flex flex-col">
        <span>{ASSESSMENT_STATUS_LABELS[r.assessmentStatus] ?? r.assessmentStatus}</span>
        {r.assessmentsRequired > 0 && (
          <span className="text-xs text-zinc-600 dark:text-zinc-400">
            {r.assessmentsPassed} of {r.assessmentsRequired} passed
          </span>
        )}
      </span>
    ),
  },
  {
    key: "eligibility",
    header: "Eligibility",
    cell: (r) => (
      <Pill tone={ELIGIBILITY_TONES[r.eligibilityStatus] ?? "neutral"}>
        {ELIGIBILITY_LABELS[r.eligibilityStatus] ?? r.eligibilityStatus}
      </Pill>
    ),
  },
  {
    key: "certificate",
    header: "Certificate",
    cell: (r) =>
      r.certificateStatus === "none" ? (
        <span className="text-zinc-500">None</span>
      ) : (
        <span className="flex flex-col gap-0.5">
          <StateBadge state={certificateDisplayState(r.certificateStatus)} />
          {r.certificateNumber && (
            <span className="font-mono text-xs break-all">{r.certificateNumber}</span>
          )}
          {r.certificateExpiresOn && r.certificateStatus !== "revoked" && (
            <span className="text-xs text-zinc-600 dark:text-zinc-400">
              {r.certificateStatus === "expired" ? "Expired" : "Expires"} {r.certificateExpiresOn}
            </span>
          )}
        </span>
      ),
  },
  {
    key: "link",
    header: "Details",
    cell: (r) => (
      <Link
        href={`/org/${encodeURIComponent(slug)}/enrollments/${encodeURIComponent(r.enrollmentId)}/progress`}
        className="text-xs underline"
      >
        Progress<span className="sr-only"> of {learnerLabel(r.learnerName)}</span>
      </Link>
    ),
  },
];

export function LearnersScreen({
  slug,
  data,
  invalid,
  options,
}: ScreenProps<ReportPage<LearnerReportItem, LearnerQuery>>) {
  const q = data.query;
  const query = q as unknown as Record<string, unknown>;
  return (
    <div className="flex flex-col gap-6">
      <Section title="Filters">
        <FilterForm
          action={reportsAction(slug)}
          hidden={{ report: "learners" }}
          clearHref={clearFiltersHref(slug, "learners", query)}
        >
          <TextFilter
            label="Learner (name or email)"
            name="learner"
            value={q.learner}
            maxLength={REPORT_LEARNER_SEARCH_MAX}
          />
          <ProgramSelect value={q.program} options={options} />
          <CohortSelect value={q.cohort} program={q.program} options={options} />
          <SelectFilter
            label="Enrollment status"
            name="enrollmentStatus"
            value={q.enrollmentStatus}
            options={optionsOf(ENROLLMENT_STATUS_LABELS)}
          />
          <SelectFilter
            label="Eligibility"
            name="eligibility"
            value={q.eligibility}
            options={optionsOf(ELIGIBILITY_LABELS)}
          />
          <SelectFilter
            label="Assessments"
            name="assessmentStatus"
            value={q.assessmentStatus}
            options={optionsOf(ASSESSMENT_STATUS_LABELS)}
          />
          <SelectFilter
            label="Certificate"
            name="certificateStatus"
            value={q.certificateStatus}
            options={optionsOf(LEARNER_CERTIFICATE_LABELS)}
          />
          <SortAndSize sort={q.sort} pageSize={q.pageSize} labels={LEARNER_SORT_LABELS} />
        </FilterForm>
        <FilterStatus
          slug={slug}
          screen="learners"
          query={query}
          invalid={invalid}
          options={options}
        />
      </Section>
      <SummaryCards
        title="Learner progress summary"
        items={[{ label: "Enrollments matching the filters", value: data.total }]}
      />
      <PagedResult
        slug={slug}
        screen="learners"
        data={data}
        filtered={isFiltered(slug, "learners", query)}
        noun={["enrollment", "enrollments"]}
        nothing="No learners have been enrolled in this organization yet."
        caption="Learner progress report"
        columns={learnerColumns(slug)}
        rowKey={(r) => r.enrollmentId}
      />
      <p className="text-xs text-zinc-500">
        Eligibility is decided by the database with the same rules as certificate issuing. Only
        approved hours count; pending hours are shown separately. Former members are listed without
        a name or email.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------------- D. hours

function HoursViewSwitch({
  slug,
  view,
  shared,
}: {
  slug: string;
  view: "summary" | "entries";
  shared: { program?: string; cohort?: string; learner?: string };
}) {
  return (
    <ViewSwitch
      label="Training hours view"
      options={[
        {
          key: "summary",
          label: HOURS_VIEW_LABELS.summary,
          href: reportHref(slug, "hours", shared),
          current: view === "summary",
        },
        {
          key: "entries",
          label: HOURS_VIEW_LABELS.entries,
          href: reportHref(slug, "hours-entries", shared),
          current: view === "entries",
        },
      ]}
    />
  );
}

const minutesCell = (n: number) =>
  n === 0 ? <span className="text-zinc-400 dark:text-zinc-600">0m</span> : formatMinutes(n);

const hoursSummaryColumns: readonly Column<HoursSummaryItem>[] = [
  {
    key: "learner",
    header: "Learner",
    cell: (r) => <LearnerCell name={r.learnerName} email={r.learnerEmail} />,
  },
  {
    key: "program",
    header: "Program / cohort",
    cell: (r) => <ProgramCohortCell program={r.programName} cohort={r.cohortName} />,
  },
  {
    key: "category",
    header: "Category",
    cell: (r) => HOUR_CATEGORY_FILTER_LABELS[r.category] ?? r.category,
  },
  {
    key: "approved",
    header: "Approved",
    numeric: true,
    cell: (r) => minutesCell(r.approvedMinutes),
  },
  {
    key: "pending",
    header: "Pending review",
    numeric: true,
    cell: (r) => minutesCell(r.pendingMinutes),
  },
  {
    key: "rejected",
    header: "Rejected",
    numeric: true,
    cell: (r) => minutesCell(r.rejectedMinutes),
  },
  {
    key: "revoked",
    header: "Approval revoked",
    numeric: true,
    cell: (r) => minutesCell(r.revokedMinutes),
  },
  {
    key: "withdrawn",
    header: "Withdrawn",
    numeric: true,
    cell: (r) => minutesCell(r.withdrawnMinutes),
  },
  {
    key: "submitted",
    header: "Submitted (not withdrawn)",
    numeric: true,
    cell: (r) => minutesCell(r.submittedMinutes),
  },
];

export function HoursSummaryScreen({
  slug,
  data,
  invalid,
  options,
}: ScreenProps<ReportPage<HoursSummaryItem, HoursSummaryQuery>>) {
  const q = data.query;
  const query = q as unknown as Record<string, unknown>;
  return (
    <div className="flex flex-col gap-6">
      <HoursViewSwitch
        slug={slug}
        view="summary"
        shared={{ program: q.program, cohort: q.cohort, learner: q.learner }}
      />
      <Section title="Filters">
        <FilterForm
          action={reportsAction(slug)}
          hidden={{ report: "hours" }}
          clearHref={clearFiltersHref(slug, "hours", query)}
        >
          <TextFilter
            label="Learner (name or email)"
            name="learner"
            value={q.learner}
            maxLength={REPORT_LEARNER_SEARCH_MAX}
          />
          <ProgramSelect value={q.program} options={options} />
          <CohortSelect value={q.cohort} program={q.program} options={options} />
          <SelectFilter
            label="Category"
            name="category"
            value={q.category}
            options={optionsOf(HOUR_CATEGORY_FILTER_LABELS)}
          />
          <SortAndSize sort={q.sort} pageSize={q.pageSize} labels={HOURS_SUMMARY_SORT_LABELS} />
        </FilterForm>
        <FilterStatus
          slug={slug}
          screen="hours"
          query={query}
          invalid={invalid}
          options={options}
        />
      </Section>
      <SummaryCards
        title="Training hours summary"
        items={[{ label: "Learner and category rows matching", value: data.total }]}
      />
      <PagedResult
        slug={slug}
        screen="hours"
        data={data}
        filtered={isFiltered(slug, "hours", query)}
        noun={["row", "rows"]}
        nothing="No training hours have been logged in this organization yet."
        caption="Training hours by learner and category"
        columns={hoursSummaryColumns}
        rowKey={(r) => `${r.enrollmentId}:${r.category}`}
      />
      <p className="text-xs text-zinc-500">
        Only approved minutes count toward requirements. Pending, rejected, withdrawn and revoked
        minutes are listed separately and never as approved.
      </p>
    </div>
  );
}

const hoursEntryColumns: readonly Column<HoursEntryItem>[] = [
  { key: "date", header: "Activity date", cell: (r) => r.activityDate },
  {
    key: "learner",
    header: "Learner",
    cell: (r) => <LearnerCell name={r.learnerName} email={r.learnerEmail} />,
  },
  {
    key: "program",
    header: "Program / cohort",
    cell: (r) => <ProgramCohortCell program={r.programName} cohort={r.cohortName} />,
  },
  {
    key: "category",
    header: "Category",
    cell: (r) => HOUR_CATEGORY_FILTER_LABELS[r.category] ?? r.category,
  },
  { key: "minutes", header: "Time", numeric: true, cell: (r) => formatMinutes(r.minutes) },
  {
    key: "status",
    header: "Status",
    cell: (r) => (
      <Pill tone={HOUR_STATUS_TONES[r.status] ?? "neutral"}>
        {HOUR_STATUS_LABELS[r.status] ?? r.status}
      </Pill>
    ),
  },
  { key: "submitted", header: "Submitted", cell: (r) => formatDate(r.submittedAt) },
  {
    key: "reviewed",
    header: "Reviewed",
    cell: (r) =>
      r.reviewedAt ? (
        <span className="flex flex-col">
          <span>{formatDate(r.reviewedAt)}</span>
          <span className="text-xs text-zinc-600 dark:text-zinc-400">
            {r.reviewerName ?? "Former member"}
          </span>
        </span>
      ) : (
        <span className="text-zinc-500">Not reviewed</span>
      ),
  },
  {
    key: "revoked",
    header: "Approval revoked",
    cell: (r) => (r.revokedAt ? formatDate(r.revokedAt) : ""),
  },
];

export function HoursEntriesScreen({
  slug,
  data,
  invalid,
  options,
}: ScreenProps<ReportPage<HoursEntryItem, HoursEntryQuery>>) {
  const q = data.query;
  const query = q as unknown as Record<string, unknown>;
  return (
    <div className="flex flex-col gap-6">
      <HoursViewSwitch
        slug={slug}
        view="entries"
        shared={{ program: q.program, cohort: q.cohort, learner: q.learner }}
      />
      <Section title="Filters">
        <FilterForm
          action={reportsAction(slug)}
          hidden={{ report: "hours", view: "entries" }}
          clearHref={clearFiltersHref(slug, "hours-entries", query)}
        >
          <TextFilter
            label="Learner (name or email)"
            name="learner"
            value={q.learner}
            maxLength={REPORT_LEARNER_SEARCH_MAX}
          />
          <ProgramSelect value={q.program} options={options} />
          <CohortSelect value={q.cohort} program={q.program} options={options} />
          <SelectFilter
            label="Category"
            name="category"
            value={q.category}
            options={optionsOf(HOUR_CATEGORY_FILTER_LABELS)}
          />
          <SelectFilter
            label="Approval status"
            name="status"
            value={q.status}
            options={optionsOf(HOUR_STATUS_LABELS)}
          />
          <DateRangeFields
            name="submission"
            fromLabel="Submitted from"
            fromName="submittedFrom"
            fromValue={q.submittedFrom}
            toLabel="Submitted to"
            toName="submittedTo"
            toValue={q.submittedTo}
          />
          <DateRangeFields
            name="approval"
            fromLabel="Approved from"
            fromName="approvedFrom"
            fromValue={q.approvedFrom}
            toLabel="Approved to"
            toName="approvedTo"
            toValue={q.approvedTo}
          />
          <SortAndSize sort={q.sort} pageSize={q.pageSize} labels={HOURS_ENTRY_SORT_LABELS} />
        </FilterForm>
        <p className="text-xs text-zinc-500">
          Dates are calendar days in UTC and include both ends; a date range can be at most 10
          years. An approval date filter shows approved entries only.
        </p>
        <FilterStatus
          slug={slug}
          screen="hours-entries"
          query={query}
          invalid={invalid}
          options={options}
        />
      </Section>
      <SummaryCards
        title="Hour entries summary"
        items={[{ label: "Entries matching the filters", value: data.total }]}
      />
      <PagedResult
        slug={slug}
        screen="hours-entries"
        data={data}
        filtered={isFiltered(slug, "hours-entries", query)}
        noun={["entry", "entries"]}
        nothing="No training hours have been logged in this organization yet."
        caption="Training hour entries"
        columns={hoursEntryColumns}
        rowKey={(r) => r.hourEntryId}
      />
    </div>
  );
}

// ------------------------------------------------------------------------- E. certificates

const certificateColumns: readonly Column<CertificateReportItem>[] = [
  {
    key: "holder",
    header: "Holder",
    cell: (r) => <LearnerCell name={r.learnerName} email={r.learnerEmail} />,
  },
  {
    key: "certificate",
    header: "Certificate",
    cell: (r) => (
      <span className="flex flex-col">
        <span>{r.certificateTitle}</span>
        <span className="font-mono text-xs break-all text-zinc-600 dark:text-zinc-400">
          {r.certificateNumber}
        </span>
      </span>
    ),
  },
  { key: "program", header: "Program", cell: (r) => r.programName },
  { key: "issued", header: "Issued", cell: (r) => r.issuedOn },
  {
    key: "expires",
    header: "Expires",
    cell: (r) =>
      r.expiresOn ? (
        <span className="flex flex-col">
          <span>{r.expiresOn}</span>
          {r.daysRemaining !== null && r.status !== "revoked" && (
            <span className="text-xs text-zinc-600 dark:text-zinc-400">
              {r.daysRemaining >= 0
                ? `${r.daysRemaining} ${r.daysRemaining === 1 ? "day" : "days"} left`
                : `${-r.daysRemaining} ${r.daysRemaining === -1 ? "day" : "days"} ago`}
            </span>
          )}
        </span>
      ) : (
        "Never"
      ),
  },
  {
    key: "status",
    header: "Status",
    cell: (r) => (
      <span className="flex flex-col gap-0.5">
        <StateBadge state={certificateDisplayState(r.status)} />
        {r.status.startsWith("expiring_") && (
          <span className="text-xs text-zinc-600 dark:text-zinc-400">
            {CERTIFICATE_STATUS_LABELS[r.status]}
          </span>
        )}
        {r.revokedOn && (
          <span className="text-xs text-zinc-600 dark:text-zinc-400">Revoked {r.revokedOn}</span>
        )}
      </span>
    ),
  },
];

export function CertificatesScreen({
  slug,
  data,
  invalid,
  options,
}: ScreenProps<ReportPage<CertificateReportItem, CertificateQuery>>) {
  const q = data.query;
  const query = q as unknown as Record<string, unknown>;
  return (
    <div className="flex flex-col gap-6">
      <Section title="Filters">
        <FilterForm
          action={reportsAction(slug)}
          hidden={{ report: "certificates" }}
          clearHref={clearFiltersHref(slug, "certificates", query)}
        >
          <SelectFilter
            label="Status"
            name="status"
            value={q.status}
            options={optionsOf(CERTIFICATE_STATUS_LABELS)}
          />
          <ProgramSelect value={q.program} options={options} />
          <TextFilter
            label="Holder (name or email)"
            name="learner"
            value={q.learner}
            maxLength={REPORT_LEARNER_SEARCH_MAX}
          />
          <TextFilter
            label="Certificate number"
            name="number"
            value={q.number}
            maxLength={REPORT_NUMBER_SEARCH_MAX}
            placeholder="CT-2026-…"
          />
          <DateRangeFields
            name="issue"
            fromLabel="Issued from"
            fromName="issuedFrom"
            fromValue={q.issuedFrom}
            toLabel="Issued to"
            toName="issuedTo"
            toValue={q.issuedTo}
          />
          <DateRangeFields
            name="expiry"
            fromLabel="Expires from"
            fromName="expiresFrom"
            fromValue={q.expiresFrom}
            toLabel="Expires to"
            toName="expiresTo"
            toValue={q.expiresTo}
          />
          <SortAndSize sort={q.sort} pageSize={q.pageSize} labels={CERTIFICATE_SORT_LABELS} />
        </FilterForm>
        <p className="text-xs text-zinc-500">
          Dates are calendar days in UTC and include both ends; a date range can be at most 10
          years. An expiry date filter leaves out certificates that never expire. This report has no
          cohort filter.
        </p>
        <FilterStatus
          slug={slug}
          screen="certificates"
          query={query}
          invalid={invalid}
          options={options}
        />
      </Section>
      <SummaryCards
        title="Certificate summary"
        items={[{ label: "Certificates matching the filters", value: data.total }]}
      />
      <PagedResult
        slug={slug}
        screen="certificates"
        data={data}
        filtered={isFiltered(slug, "certificates", query)}
        noun={["certificate", "certificates"]}
        nothing="No certificates have been issued in this organization yet."
        caption="Certificate report"
        columns={certificateColumns}
        rowKey={(r) => r.certificateId}
      />
      <p className="text-xs text-zinc-500">
        States and days remaining are calculated by the database (24-hour days from now). A revoked
        certificate is never shown as valid or expiring.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------------- My report

/** The learner's own report: one card per enrollment (no other learner's data exists here). */
export function MyReportScreen({ slug, items }: { slug: string; items: readonly MyReportItem[] }) {
  const s = encodeURIComponent(slug);
  if (items.length === 0) {
    return (
      <EmptyReport>
        You are not enrolled in any program in this organization yet. When a coordinator enrolls
        you, your progress, hours and certificates will appear here. See{" "}
        <Link href={`/org/${s}/my-training`} className="underline">
          My training
        </Link>
        .
      </EmptyReport>
    );
  }
  return (
    <ul className="flex flex-col gap-4">
      {items.map((e) => (
        <li
          key={e.enrollmentId}
          className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h3 className="font-semibold break-words">{e.programName}</h3>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                {e.cohortName} ·{" "}
                {ENROLLMENT_STATUS_LABELS[e.enrollmentStatus] ?? e.enrollmentStatus}
              </p>
            </div>
            <Pill tone={ELIGIBILITY_TONES[e.eligibilityStatus] ?? "neutral"}>
              {ELIGIBILITY_LABELS[e.eligibilityStatus] ?? e.eligibilityStatus}
            </Pill>
          </div>
          <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-zinc-600 dark:text-zinc-400">Dates</dt>
              <dd>
                Enrolled {e.enrolledOn ?? "—"}
                {e.completedOn ? ` · Completed ${e.completedOn}` : ""}
                {e.withdrawnOn ? ` · Withdrawn ${e.withdrawnOn}` : ""}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-zinc-600 dark:text-zinc-400">Requirements met</dt>
              <dd className="tabular-nums">
                {e.requirementsMet} of {e.requirementsTotal}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-zinc-600 dark:text-zinc-400">Approved hours</dt>
              <dd className="tabular-nums">
                {formatMinutes(e.approvedMinutes)}
                {e.requiredMinutes > 0 ? ` of ${formatMinutes(e.requiredMinutes)} required` : ""}
                {e.pendingMinutes > 0
                  ? ` · ${formatMinutes(e.pendingMinutes)} pending review (not counted yet)`
                  : ""}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-zinc-600 dark:text-zinc-400">Assessments</dt>
              <dd>
                {ASSESSMENT_STATUS_LABELS[e.assessmentStatus] ?? e.assessmentStatus}
                {e.assessmentsRequired > 0
                  ? ` (${e.assessmentsPassed} of ${e.assessmentsRequired} passed)`
                  : ""}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs text-zinc-600 dark:text-zinc-400">Certificate</dt>
              <dd className="flex flex-wrap items-center gap-2">
                {e.certificateStatus === "none" ? (
                  <span>No certificate yet</span>
                ) : (
                  <>
                    <StateBadge state={certificateDisplayState(e.certificateStatus)} />
                    {e.certificateNumber && (
                      <span className="font-mono text-xs break-all">{e.certificateNumber}</span>
                    )}
                    {e.certificateExpiresOn && e.certificateStatus !== "revoked" && (
                      <span className="text-xs text-zinc-600 dark:text-zinc-400">
                        {e.certificateStatus === "expired" ? "Expired" : "Expires"}{" "}
                        {e.certificateExpiresOn}
                      </span>
                    )}
                  </>
                )}
              </dd>
            </div>
          </dl>
          <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <Link href={`/org/${s}/my-progress`} className="underline">
              Full progress
            </Link>
            <Link href={`/org/${s}/my-hours`} className="underline">
              My approved hours
            </Link>
            {e.certificateStatus !== "none" && (
              <Link href={`/org/${s}/my-certificates`} className="underline">
                My certificates
              </Link>
            )}
          </p>
        </li>
      ))}
    </ul>
  );
}
