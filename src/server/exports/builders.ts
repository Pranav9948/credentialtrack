import "server-only";
import { MEMBER_ROLES } from "@/server/authz/permissions";
import {
  ExportBuildError,
  ExportStorageError,
  type ExportBuilder,
  type ExportBuilders,
} from "@/lib/report-exports/worker";
import type { MemberRole } from "@/server/db/schema";
import { getFileStorage } from "@/server/storage/config";
import type { FileStorage } from "@/server/storage/file-storage";
import { CSV_REPORT_TYPES, buildCsvExport, type CsvReportType } from "./csv-reports";
import { buildEvidencePack } from "./evidence-pack";
import { buildPdfExport } from "./pdf-reports";

/**
 * The export builders, by export type (registry from Stage 12.6). A worker only claims jobs
 * whose type has a builder here.
 *
 *   Stage 12.5  CSV of the five staff reports (completion, cohorts, learners, hours summary,
 *               hours entries, certificates)  -> ./csv-reports.ts
 *   Stage 12.7  PDF of the same reports        -> ./pdf-reports.ts
 *   Stage 12.8  evidence packs (ZIP, one enrollment; staff or the learner) -> ./evidence-pack.ts
 *
 * The registry is keyed by report type (the shared worker interface is unchanged): one builder
 * per staff report, which builds the job's format - `csv` or `pdf` - and refuses anything else
 * as `unsupported`. Both formats read the same rows through the same trusted SQL.
 *
 * Every builder works AS THE REQUESTER: the database context is the requester's user and
 * organization and the role is the requester's CURRENT role (read by app.claim_report_export at
 * claim time). The report functions check that role again on every call; a lost role fails the
 * export with `permission_lost`.
 *
 * Used by the in-process worker (./local-worker.ts), the small-export path of a request
 * (./requests.ts) and the `npm run exports:worker` process. The Lambda handler has its own
 * (still empty) registry until Stage 12.10.
 */

export function reportBuilder(type: CsvReportType): ExportBuilder {
  return async (job, { signal }) => {
    if ((job.format !== "csv" && job.format !== "pdf") || job.scope !== "organization") {
      throw new ExportBuildError("unsupported");
    }
    if (!(MEMBER_ROLES as readonly string[]).includes(job.requesterRole)) {
      throw new ExportBuildError("permission_lost");
    }
    const actor = {
      user: { id: job.requestedByUserId },
      org: { id: job.organizationId },
      role: job.requesterRole as MemberRole,
    };
    return job.format === "pdf"
      ? buildPdfExport(actor, type, job.parameters, { signal })
      : buildCsvExport(actor, type, job.parameters, { signal });
  };
}

/**
 * Evidence packs (Stage 12.8). `storage` (tests) defaults to the configured file storage, read
 * when the job runs: the certificate PDF is read from (or first stored in) it.
 */
export function evidencePackBuilder(storage?: () => FileStorage | null): ExportBuilder {
  return async (job, { signal }) => {
    const files = (storage ?? getFileStorage)();
    if (!files) throw new ExportStorageError();
    return buildEvidencePack(job, { signal, storage: files });
  };
}

export const EXPORT_BUILDERS: ExportBuilders = {
  ...Object.fromEntries(CSV_REPORT_TYPES.map((type) => [type, reportBuilder(type)])),
  evidence_pack: evidencePackBuilder(),
};
