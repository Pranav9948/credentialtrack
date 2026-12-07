import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { parseDownloadNotice } from "@/lib/report-exports/download-notices";
import { EXPORT_LIMITS } from "@/lib/report-exports/model";
import { requireOrgPermission } from "@/server/authz/org-access";
import { scheduleExportWork } from "@/server/exports/local-worker";
import { listMyLearnerExports, parseExportsPage } from "@/server/exports/service";
import { getMyReport } from "@/server/training/reports";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { createEvidencePackAction } from "../reports/export-actions";
import { ActionForm } from "../_training/action-form";
import { ServiceUnavailable, isServiceUnavailable } from "../_training/certificate-ui";
import { DownloadNoticeBanner, ExportNotice, MyExportsScreen } from "../_training/export-views";
import { MyReportScreen } from "../_training/report-views";

export const metadata = { title: "My report" };

/**
 * A learner's own report (Stage 12.3; records:view-own): one summary per enrollment - progress,
 * approved and pending hours, assessments, eligibility and certificate. The database selects the
 * rows by the signed-in user (app.my_report); the address has no learner or enrollment id, so
 * there is nothing to change to see someone else's report.
 *
 * Stage 12.8: "Create evidence pack" per enrollment (the database accepts only the learner's own
 * enrollment) and the learner's evidence packs - status, safe failure message and the ZIP
 * download (requester only; checked again on every download).
 */
export default function MyReportPage({ params, searchParams }: PageProps<"/org/[slug]/my-report">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-10 sm:px-6">
      <Suspense
        fallback={
          <p role="status" className="text-zinc-500">
            Loading your report…
          </p>
        }
      >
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
  const s = access.org.slug;
  const raw = await searchParams;
  let items;
  try {
    items = await getMyReport(access);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    return (
      <div className="flex flex-col gap-8">
        <OrgNav slug={s} name={access.org.name} role={access.role} current="my-report" />
        <ServiceUnavailable what="Your report and progress figures" />
      </div>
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
  const downloadHref = (id: string) => `/org/${s}/exports/${id}/download`;
  const pageHref = (p: number) =>
    p > 1 ? `/org/${s}/my-report?page=${p}#evidence-packs` : `/org/${s}/my-report#evidence-packs`;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="my-report" />
      <div>
        <h2 className="text-xl font-semibold">My report</h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          A summary of your training in {access.org.name}. Only approved hours count toward your
          requirements; eligibility is decided with the same rules used to issue certificates.
        </p>
      </div>
      {downloadNotice && <DownloadNoticeBanner notice={downloadNotice} />}
      {notice && <ExportNotice item={notice} downloadHref={downloadHref} />}
      <MyReportScreen slug={s} items={items} />

      <section
        id="evidence-packs"
        aria-labelledby="evidence-packs-title"
        className="flex flex-col gap-3"
      >
        <h3 id="evidence-packs-title" className="text-lg font-semibold">
          Evidence packs
        </h3>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          A ZIP file for one enrollment: a summary PDF, your approved hours, assessment attempts and
          course completions (CSV), your certificate PDF when you have one that is not revoked, and
          a manifest. It is created in the background and kept for {EXPORT_LIMITS.retentionDays}{" "}
          days. Only you can download it.
        </p>
        {items.length === 0 ? (
          <p className="text-sm text-zinc-500">You have no enrollments yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {items.map((i) => (
              <li key={i.enrollmentId}>
                <ActionForm
                  action={createEvidencePackAction.bind(null, s, i.enrollmentId)}
                  submitLabel={`Create evidence pack: ${i.programName} - ${i.cohortName}`}
                  variant="subtle"
                  className="flex flex-wrap items-center gap-2"
                />
              </li>
            ))}
          </ul>
        )}
        {exports ? (
          <MyExportsScreen page={exports} href={pageHref} downloadHref={downloadHref} />
        ) : (
          <ServiceUnavailable what="Your evidence packs" />
        )}
      </section>
    </div>
  );
}
