import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { getMyReport, reportErrorFor } from "@/server/training/reports";

/**
 * GET /api/v1/orgs/{slug}/my/report   (records:view-own - learners)
 *
 * Stage 12.4 (design §8/§16): the signed-in learner's OWN report - the SAME loader as the My
 * report page (app.my_report). There is no learner, user or enrollment parameter: the database
 * selects the rows by the session user, so no other learner's report can be requested. Any
 * query parameter is refused (400).
 *
 * Response: `{ data: MyReportItem[] }` (newest enrollment first; dates "YYYY-MM-DD" text).
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/report",
    params,
    query: z.strictObject({}),
    org: { slug: ({ params }) => params.slug, permission: "records:view-own", required: true },
    mapError: reportErrorFor,
  },
  async ({ user, org }) => getMyReport({ user, org, role: org.role }),
);
