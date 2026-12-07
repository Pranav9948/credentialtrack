import { z } from "zod";
import { apiRoute, withMeta } from "@/server/api/handler";
import {
  certificateQuerySchema,
  getCertificateReport,
  reportErrorFor,
  reportPageMeta,
} from "@/server/training/reports";

/**
 * GET /api/v1/orgs/{slug}/reports/certificates   (reports:view - owner, admin, coordinator)
 *
 * Report E (Stage 12.4): one page of certificates - the SAME loader as the Certificates tab
 * (app.report_certificates; states computed by the database's clock).
 *
 *   status       all (default) | valid | expiring_30 | expiring_60 | expiring_90 | expired |
 *                revoked | no_expiry
 *   program      program id (no cohort filter: the database function has none)
 *   learner      holder name or email contains (1-100)      number   contains (1-40)
 *   issuedFrom, issuedTo, expiresFrom, expiresTo   YYYY-MM-DD (UTC days, inclusive; start <= end;
 *                at most 10 years)
 *   sort         issued_desc (default) | issued_asc | expiry_asc | number_asc | holder_asc
 *   page, pageSize   as for every report
 *
 * Response: `{ data: CertificateReportItem[], meta: { page, pageSize, total, totalPages, hasNext,
 * hasPrevious } }`. Never verification codes, storage keys or revocation reasons.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/reports/certificates",
    params,
    query: certificateQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "reports:view", required: true },
    mapError: reportErrorFor,
  },
  async ({ user, org, query }) => {
    const page = await getCertificateReport({ user, org, role: org.role }, query);
    return withMeta(page.items, reportPageMeta(page));
  },
);
