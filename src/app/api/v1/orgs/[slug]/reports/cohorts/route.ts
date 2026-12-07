import { z } from "zod";
import { apiRoute, withMeta } from "@/server/api/handler";
import {
  cohortQuerySchema,
  getCohortReport,
  reportErrorFor,
  reportPageMeta,
} from "@/server/training/reports";

/**
 * GET /api/v1/orgs/{slug}/reports/cohorts   (reports:view - owner, admin, coordinator)
 *
 * Report B (Stage 12.4): one page of cohorts - the SAME loader as the Cohorts tab
 * (app.report_cohorts): filtered, sorted, counted and paged in PostgreSQL.
 *
 *   program, cohort   ids (optional)
 *   cohortStatus      all (default) | planned | active | completed | cancelled
 *   sort              start_desc (default) | name_asc | program_asc
 *   page              1.. (offset at most 100,000)      pageSize   1..100 (default 25)
 *
 * Response: `{ data: CohortReportItem[], meta: { page, pageSize, total, totalPages, hasNext,
 * hasPrevious } }` (total = all matching rows, from the database). Dates are "YYYY-MM-DD" text.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/reports/cohorts",
    params,
    query: cohortQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "reports:view", required: true },
    mapError: reportErrorFor,
  },
  async ({ user, org, query }) => {
    const page = await getCohortReport({ user, org, role: org.role }, query);
    return withMeta(page.items, reportPageMeta(page));
  },
);
