import { Suspense } from "react";
import { parseDownloadNotice } from "@/lib/report-exports/download-notices";
import { requireOrgPermission } from "@/server/authz/org-access";
import { scheduleExportWork } from "@/server/exports/local-worker";
import { listMyLearnerExports, parseExportsPage } from "@/server/exports/service";
import { getMyReport } from "@/server/training/reports";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { isServiceUnavailable } from "../_training/certificate-ui";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { MyReportView } from "./my-report-view";

export const metadata = { title: "My report" };

/**
 * A learner's own report (Stage 12.3; records:view-own): one summary per enrollment - progress,
 * assessments, eligibility and certificate. The database selects the
 * rows by the signed-in user (app.my_report); the address has no learner or enrollment id, so
 * there is nothing to change to see someone else's report.
 *
 * Stage 12.8: "Create evidence pack" per enrollment (the database accepts only the learner's own
 * enrollment) and the learner's evidence packs - status, safe failure message and the ZIP
 * download (requester only; checked again on every download).
 */
export default function MyReportPage({ params, searchParams }: PageProps<"/org/[slug]/my-report">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading your report…" />}>
        <MyReport params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

type Raw = Record<string, string | string[] | undefined>;

async function MyReport({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Raw>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myReport,
    `/org/${slug}/my-report`,
  );
  const view = {
    slug: access.org.slug,
    orgName: access.org.name,
    role: access.role,
  };
  const raw = await searchParams;
  let items;
  try {
    items = await getMyReport(access);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    return (
      <MyReportView
        {...view}
        items={null}
        exports={null}
        notice={undefined}
        downloadNotice={null}
      />
    );
  }

  const page = parseExportsPage(raw.page);
  let exports: Awaited<ReturnType<typeof listMyLearnerExports>> | null;
  try {
    exports = await listMyLearnerExports(access, page);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    exports = null;
  }
  // The "sweep on the next request": process due exports after the response.
  scheduleExportWork();
  const justRequested = typeof raw.export === "string" ? raw.export : undefined;
  const notice = exports?.items.find((i) => i.exportId === justRequested);
  // Stage 12.9: ?download=<code> after a refused download (fixed codes only).
  const downloadNotice = parseDownloadNotice(raw.download);

  return (
    <MyReportView
      {...view}
      items={items}
      exports={exports}
      notice={notice}
      downloadNotice={downloadNotice}
    />
  );
}
