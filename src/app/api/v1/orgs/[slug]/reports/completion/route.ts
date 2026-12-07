import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import {
  completionQuerySchema,
  getCompletionReport,
  reportErrorFor,
} from "@/server/training/reports";

/**
 * GET /api/v1/orgs/{slug}/reports/completion   (reports:view - owner, admin, coordinator)
 *
 * Report A (Stage 12.4): organization completion - the SAME loader as the Completion tab of the
 * reporting dashboard (app.report_completion). Not paged.
 *
 *   program   program id (optional)       cohort   cohort id (optional)
 *
 * Response: `{ data: { organizationName, generatedAt, summary, programs[] } }`. Unknown
 * parameters or invalid values -> 400 with fieldErrors; the database is not called.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/reports/completion",
    params,
    query: completionQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "reports:view", required: true },
    mapError: reportErrorFor,
  },
  async ({ user, org, query }) => getCompletionReport({ user, org, role: org.role }, query),
);
