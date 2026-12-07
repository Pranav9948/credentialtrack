import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { listOrgCohorts } from "@/server/training/cohorts";
import { listPrograms } from "@/server/training/programs";
import {
  getCertificateReport,
  getCohortReport,
  getCompletionReport,
  getHoursEntryReport,
  getHoursSummaryReport,
  getLearnerReport,
  parseCertificateQuery,
  parseCohortQuery,
  parseCompletionQuery,
  parseHoursEntryQuery,
  parseHoursSummaryQuery,
  parseHoursView,
  parseLearnerQuery,
  parseReportKind,
} from "@/server/training/reports";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { ActionForm } from "../_training/action-form";
import { ServiceUnavailable, isServiceUnavailable } from "../_training/certificate-ui";
import { ReportTabs } from "../_training/report-ui";
import {
  CertificatesScreen,
  CohortsScreen,
  CompletionScreen,
  type FilterOptions,
  HoursEntriesScreen,
  HoursSummaryScreen,
  LearnersScreen,
} from "../_training/report-views";
import { exportReportCsvAction, exportReportPdfAction } from "./export-actions";

export const metadata = { title: "Reports" };

/**
 * The staff reporting dashboard (Stage 12.3): owner, admin, coordinator (reports:view - checked
 * here, again by the loaders and again by every database function). Five reports as tabs, each
 * with its own address (`?report=`). Only the selected report is loaded: ONE trusted database
 * function call (drizzle/0035) that filters, sorts, counts and pages in PostgreSQL, plus the
 * program and cohort names for the filter lists. The filters are a plain GET form.
 */
export default function ReportsPage({ params, searchParams }: PageProps<"/org/[slug]/reports">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-10 sm:px-6">
      <Suspense
        fallback={
          <p role="status" className="text-zinc-500">
            Loading reports…
          </p>
        }
      >
        <Reports params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

type Raw = Record<string, string | string[] | undefined>;

interface Common {
  invalid: Record<string, string>;
  options: FilterOptions;
  /** Program/cohort carried to the other tabs. */
  shared: { program?: string; cohort?: string };
  /** Stage 12.5: what "Export CSV" exports - this report with the filters on screen. */
  exportable: { report: string; query: Record<string, unknown> };
}
type Loaded = Common &
  (
    | { screen: "completion"; data: Awaited<ReturnType<typeof getCompletionReport>> }
    | { screen: "cohorts"; data: Awaited<ReturnType<typeof getCohortReport>> }
    | { screen: "learners"; data: Awaited<ReturnType<typeof getLearnerReport>> }
    | { screen: "hours"; data: Awaited<ReturnType<typeof getHoursSummaryReport>> }
    | { screen: "hours-entries"; data: Awaited<ReturnType<typeof getHoursEntryReport>> }
    | { screen: "certificates"; data: Awaited<ReturnType<typeof getCertificateReport>> }
  );

function Screen({ slug, loaded }: { slug: string; loaded: Loaded }) {
  const { invalid, options } = loaded;
  switch (loaded.screen) {
    case "completion":
      return (
        <CompletionScreen slug={slug} data={loaded.data} invalid={invalid} options={options} />
      );
    case "cohorts":
      return <CohortsScreen slug={slug} data={loaded.data} invalid={invalid} options={options} />;
    case "learners":
      return <LearnersScreen slug={slug} data={loaded.data} invalid={invalid} options={options} />;
    case "hours":
      return (
        <HoursSummaryScreen slug={slug} data={loaded.data} invalid={invalid} options={options} />
      );
    case "hours-entries":
      return (
        <HoursEntriesScreen slug={slug} data={loaded.data} invalid={invalid} options={options} />
      );
    case "certificates":
      return (
        <CertificatesScreen slug={slug} data={loaded.data} invalid={invalid} options={options} />
      );
  }
}

async function Reports({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Raw>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.reports,
    `/org/${slug}/reports`,
  );
  const raw = await searchParams;
  const report = parseReportKind(raw.report);
  const view = parseHoursView(raw.view);
  const s = access.org.slug;

  const filterOptions = async (): Promise<FilterOptions> => {
    const [programs, cohorts] = await Promise.all([
      listPrograms(access, "all"),
      report === "certificates" ? Promise.resolve([]) : listOrgCohorts(access),
    ]);
    return {
      programs: programs.map((p) => ({
        id: p.id,
        name: p.name,
        archived: p.status === "archived",
      })),
      cohorts: cohorts.map((c) => ({
        id: c.id,
        name: c.name,
        programId: c.program.id,
        programName: c.program.name,
      })),
    };
  };

  const shared = (q: { program?: string; cohort?: string }) => ({
    program: q.program,
    cohort: q.cohort,
  });
  /** Only the selected report is loaded (one database function call) plus the filter lists. */
  const load = async (): Promise<Loaded> => {
    switch (report) {
      case "completion": {
        const { query, invalid } = parseCompletionQuery(raw);
        const [data, options] = await Promise.all([
          getCompletionReport(access, query),
          filterOptions(),
        ]);
        return {
          screen: "completion",
          data,
          invalid,
          options,
          shared: shared(query),
          exportable: { report: "completion", query },
        };
      }
      case "cohorts": {
        const { query, invalid } = parseCohortQuery(raw);
        const [data, options] = await Promise.all([
          getCohortReport(access, query),
          filterOptions(),
        ]);
        return {
          screen: "cohorts",
          data,
          invalid,
          options,
          shared: shared(query),
          exportable: { report: "cohorts", query },
        };
      }
      case "learners": {
        const { query, invalid } = parseLearnerQuery(raw);
        const [data, options] = await Promise.all([
          getLearnerReport(access, query),
          filterOptions(),
        ]);
        return {
          screen: "learners",
          data,
          invalid,
          options,
          shared: shared(query),
          exportable: { report: "learners", query },
        };
      }
      case "hours": {
        if (view === "entries") {
          const { query, invalid } = parseHoursEntryQuery(raw);
          const [data, options] = await Promise.all([
            getHoursEntryReport(access, query),
            filterOptions(),
          ]);
          return {
            screen: "hours-entries",
            data,
            invalid,
            options,
            shared: shared(query),
            exportable: { report: "hours_entries", query },
          };
        }
        const { query, invalid } = parseHoursSummaryQuery(raw);
        const [data, options] = await Promise.all([
          getHoursSummaryReport(access, query),
          filterOptions(),
        ]);
        return {
          screen: "hours",
          data,
          invalid,
          options,
          shared: shared(query),
          exportable: { report: "hours_summary", query },
        };
      }
      case "certificates": {
        const { query, invalid } = parseCertificateQuery(raw);
        const [data, options] = await Promise.all([
          getCertificateReport(access, query),
          filterOptions(),
        ]);
        return {
          screen: "certificates",
          data,
          invalid,
          options,
          shared: { program: query.program },
          exportable: { report: "certificates", query },
        };
      }
    }
  };

  let loaded: Loaded | null;
  try {
    loaded = await load();
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    loaded = null;
  }

  return (
    <div className="flex flex-col gap-6">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="reports" />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">Reports</h2>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Figures come directly from the organization&apos;s records and are calculated when the
            page loads.
          </p>
        </div>
        <div className="flex flex-wrap items-start gap-3">
          {loaded && (
            <>
              <ActionForm
                action={exportReportCsvAction.bind(
                  null,
                  s,
                  loaded.exportable.report,
                  loaded.exportable.query,
                )}
                submitLabel="Export CSV"
                variant="subtle"
                className="flex flex-col items-end gap-1"
              />
              <ActionForm
                action={exportReportPdfAction.bind(
                  null,
                  s,
                  loaded.exportable.report,
                  loaded.exportable.query,
                )}
                submitLabel="Export PDF"
                variant="subtle"
                className="flex flex-col items-end gap-1"
              />
            </>
          )}
          <Link href={`/org/${s}/reports/exports`} className="py-1.5 text-sm underline">
            My exports
          </Link>
        </div>
      </div>
      <ReportTabs slug={s} active={report} shared={loaded?.shared ?? {}} />
      {loaded ? <Screen slug={s} loaded={loaded} /> : <ServiceUnavailable what="Reports" />}
    </div>
  );
}
