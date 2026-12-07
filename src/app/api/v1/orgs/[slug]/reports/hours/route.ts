import { z } from "zod";
import { apiRoute, withMeta } from "@/server/api/handler";
import {
  getHoursEntryReport,
  getHoursSummaryReport,
  hoursQuerySchema,
  reportErrorFor,
  reportPageMeta,
} from "@/server/training/reports";

/**
 * GET /api/v1/orgs/{slug}/reports/hours   (reports:view - owner, admin, coordinator)
 *
 * Report D (Stage 12.4): training hours - the SAME loaders as the Training hours tab.
 *
 *   view   summary (default): minutes per enrollment and category by ledger status
 *                             (app.report_hours_summary)
 *          entries: one row per hour entry with its own status (app.report_hours_entries)
 *
 * Both views: program, cohort (ids), learner (1-100 characters), category (all | classroom |
 * practical | online | supervised_placement | other), page, pageSize (1..100, default 25).
 *   summary: sort   learner_asc (default) | program_asc | approved_desc
 *   entries: status all | submitted | approved | rejected | withdrawn | revoked;
 *            submittedFrom, submittedTo, approvedFrom, approvedTo   YYYY-MM-DD (UTC days,
 *            inclusive; start <= end; at most 10 years);
 *            sort   activity_desc (default) | submitted_desc | learner_asc
 *
 * A filter the chosen view does not have is refused (400). Response: `{ data: [...], meta: {
 * view, page, pageSize, total, totalPages, hasNext, hasPrevious } }`. Pending ("submitted"),
 * rejected, withdrawn and revoked minutes are never counted as approved.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/reports/hours",
    params,
    query: hoursQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "reports:view", required: true },
    mapError: reportErrorFor,
  },
  async ({ user, org, query }) => {
    const actor = { user, org, role: org.role };
    if (query.view === "entries") {
      const page = await getHoursEntryReport(actor, query.query);
      return withMeta(page.items, { view: "entries", ...reportPageMeta(page) });
    }
    const page = await getHoursSummaryReport(actor, query.query);
    return withMeta(page.items, { view: "summary", ...reportPageMeta(page) });
  },
);
