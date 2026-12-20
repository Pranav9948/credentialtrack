import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { parseDownloadNotice } from "@/lib/report-exports/download-notices";
import { requireOrgPermission } from "@/server/authz/org-access";
import { automationFeaturesEnabled } from "@/server/automation/features";
import { scheduleExportWork } from "@/server/exports/local-worker";
import {
  canSeeOrganizationExports,
  listMyExports,
  listOrganizationExports,
  parseExportsPage,
} from "@/server/exports/service";
import { listReportSchedules } from "@/server/exports/schedules";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { ServiceUnavailable, isServiceUnavailable } from "../../_training/certificate-ui";
import { OrgPageSkeleton } from "../../_training/org-skeleton";
import {
  DownloadNoticeBanner,
  ExportNotice,
  MyExportsScreen,
  OrganizationExportsScreen,
} from "../../_training/export-views";
import { ScheduleList } from "./schedule-list";

export const metadata = { title: "My exports" };

/**
 * "My exports" (Stage 12.6, design §17: /org/[slug]/reports/exports; reports:view - owner,
 * admin, coordinator). The signed-in user's OWN exports (app.my_report_exports selects them by
 * the session user - there is no user id in the address), and for owners and admins the
 * organization's export METADATA (app.org_report_exports). Opening the page also schedules a
 * worker pass after the response (the design's "sweep on the next request"). Stage 15.7: the
 * scheduled reports the session may see (own; owners and admins: all) - metadata only.
 */
export default function ExportsPage({
  params,
  searchParams,
}: PageProps<"/org/[slug]/reports/exports">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading exports…" />}>
        <Exports params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

type Raw = Record<string, string | string[] | undefined>;

async function Exports({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Raw>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.reportExports,
    `/org/${slug}/reports/exports`,
  );
  const raw = await searchParams;
  const s = access.org.slug;
  const page = parseExportsPage(raw.page);
  const orgPage = parseExportsPage(raw.orgPage);
  const showOrganization = canSeeOrganizationExports(access.role);
  const base = `/org/${s}/reports/exports`;
  const downloadHref = (id: string) => `/org/${s}/exports/${id}/download`;
  // Stage 12.5: ?export=<id> after "Export CSV" - shown only if it is in the user's own list.
  const justRequested = typeof raw.export === "string" ? raw.export : undefined;
  // Stage 12.9: ?download=<code> after a refused download (fixed codes only).
  const downloadNotice = parseDownloadNotice(raw.download);
  const href = (p: { page?: number; orgPage?: number }) => {
    const q = new URLSearchParams();
    if ((p.page ?? page) > 1) q.set("page", String(p.page ?? page));
    if (showOrganization && (p.orgPage ?? orgPage) > 1)
      q.set("orgPage", String(p.orgPage ?? orgPage));
    const text = q.toString();
    return text ? `${base}?${text}` : base;
  };

  // Scheduled reports (Stage 15.7) only while AUTOMATION_FEATURES is on: not even loaded otherwise.
  const showSchedules = automationFeaturesEnabled();
  const load = async () => {
    const [mine, organization, schedules] = await Promise.all([
      listMyExports(access, page),
      showOrganization ? listOrganizationExports(access, orgPage) : Promise.resolve(null),
      showSchedules ? listReportSchedules(access) : Promise.resolve(null),
    ]);
    return { mine, organization, schedules };
  };
  let loaded: Awaited<ReturnType<typeof load>> | null;
  try {
    loaded = await load();
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    loaded = null;
  }
  scheduleExportWork();

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="reports" />
      <div className="flex flex-col gap-2">
        <Link
          href={`/org/${s}/reports`}
          className="inline-flex min-h-9 items-center gap-1 self-start rounded-control text-sm font-medium text-brand-700 hover:underline dark:text-brand-300"
        >
          <span aria-hidden="true">←</span> Back to reports
        </Link>
        <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">Exports</h2>
        <p className="max-w-2xl text-sm text-[var(--ui-text-muted)]">
          The status of report exports. This list shows information about each export only - never
          the report data itself.
        </p>
      </div>
      {downloadNotice && <DownloadNoticeBanner notice={downloadNotice} />}
      {loaded ? (
        <>
          {(() => {
            const item = loaded.mine.items.find((i) => i.exportId === justRequested);
            return item ? <ExportNotice item={item} downloadHref={downloadHref} /> : null;
          })()}
          <MyExportsScreen
            page={loaded.mine}
            href={(p) => href({ page: p })}
            downloadHref={downloadHref}
          />
          {loaded.schedules && <ScheduleList slug={s} items={loaded.schedules} />}
          {loaded.organization && (
            <OrganizationExportsScreen
              page={loaded.organization}
              href={(p) => href({ orgPage: p })}
            />
          )}
        </>
      ) : (
        <ServiceUnavailable what="Exports" />
      )}
    </div>
  );
}
