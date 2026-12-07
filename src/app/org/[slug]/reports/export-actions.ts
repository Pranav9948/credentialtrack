"use server";

import { redirect } from "next/navigation";
import { checkOrgPermission } from "@/server/authz/org-access";
import { AppError } from "@/server/errors";
import {
  EVIDENCE_PACK_FORBIDDEN,
  requestEvidencePack,
  requestReportExport,
  type ReportFileFormat,
} from "@/server/exports/requests";
import { requestLogger } from "@/server/log/request";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import type { TrainingFormState } from "../_training/actions";

/**
 * "Export CSV" (Stage 12.5) and "Export PDF" (Stage 12.7) on the reporting dashboard. The page
 * binds the organization, the report and the filters the user is looking at; everything is
 * checked again here and in the database (a client can send anything - the organization and the
 * role come from the session, never from the form). On success the user goes to "My exports",
 * which shows the new export - ready to download, or its progress in the background. (The form
 * state and form data that useActionState passes are not needed and are ignored.)
 */
export async function exportReportCsvAction(
  slug: string,
  report: string,
  query: Record<string, unknown>,
): Promise<TrainingFormState> {
  return exportReport(slug, report, "csv", query);
}

export async function exportReportPdfAction(
  slug: string,
  report: string,
  query: Record<string, unknown>,
): Promise<TrainingFormState> {
  return exportReport(slug, report, "pdf", query);
}

async function exportReport(
  slug: string,
  report: string,
  format: ReportFileFormat,
  query: Record<string, unknown>,
): Promise<TrainingFormState> {
  const access = await checkOrgPermission(slug, TRAINING_PAGE_PERMISSIONS.reportExports);
  switch (access.status) {
    case "ok":
      break;
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(`/org/${slug}/reports`)}`);
    case "not-found":
      return { status: "error", message: "Organization not found." };
    case "suspended":
      return { status: "error", message: "This organization is suspended." };
    case "forbidden":
      return {
        status: "error",
        message: "Only coordinators, admins and owners can export reports.",
      };
  }

  let exportId: string;
  try {
    const result = await requestReportExport(
      { user: access.user, org: access.org, role: access.role },
      report,
      format,
      query && typeof query === "object" ? query : {},
    );
    exportId = result.exportId;
  } catch (error) {
    if (error instanceof AppError && error.code !== "INTERNAL") {
      return { status: "error", message: error.message };
    }
    (await requestLogger({ action: `exportReport.${format}`, slug })).error(
      { err: error },
      "Report export request failed",
    );
    return { status: "error", message: "Something went wrong. Please try again." };
  }
  redirect(`/org/${access.org.slug}/reports/exports?export=${exportId}`);
}

/**
 * Stage 12.8: "Create evidence pack" for ONE enrollment - staff on the learner progress page,
 * the learner on My Report. Only the enrollment id is bound by the page; the organization, the
 * user, the role and so the scope come from the session (requestEvidencePack), and the database
 * checks the enrollment again. Staff then see it in "My exports", learners on My Report.
 */
export async function createEvidencePackAction(
  slug: string,
  enrollmentId: string,
): Promise<TrainingFormState> {
  const access = await checkOrgPermission(slug, "org:view");
  switch (access.status) {
    case "ok":
      break;
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(`/org/${slug}`)}`);
    case "not-found":
      return { status: "error", message: "Organization not found." };
    case "suspended":
      return { status: "error", message: "This organization is suspended." };
    case "forbidden":
      return { status: "error", message: EVIDENCE_PACK_FORBIDDEN };
  }

  let exportId: string;
  try {
    const result = await requestEvidencePack(
      { user: access.user, org: access.org, role: access.role },
      enrollmentId,
    );
    exportId = result.exportId;
  } catch (error) {
    if (error instanceof AppError && error.code !== "INTERNAL") {
      return { status: "error", message: error.message };
    }
    (await requestLogger({ action: "createEvidencePack", slug })).error(
      { err: error },
      "Evidence pack request failed",
    );
    return { status: "error", message: "Something went wrong. Please try again." };
  }
  const s = access.org.slug;
  redirect(
    access.role === "learner"
      ? `/org/${s}/my-report?export=${exportId}#evidence-packs`
      : `/org/${s}/reports/exports?export=${exportId}`,
  );
}
