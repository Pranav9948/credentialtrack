import { z } from "zod";
import { apiRoute, withMeta } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { listReviewQueue, reviewQueueQuerySchema } from "@/server/training/hours";

/**
 * GET /api/v1/orgs/{slug}/cohorts/{cohortId}/hours   (hours:approve)
 *
 * The cohort's review queue - the SAME loader and rules as the review page (Stage 10.8):
 * filtered, sorted and paged in the database.
 *
 *   status    submitted (default) | approved | rejected | withdrawn | revoked | all
 *   category  classroom | practical | online | supervised_placement | other
 *   assigned  me - entries whose effective reviewer is the caller (from the session)
 *   sort      submitted (default) | activity | status | category | reviewer
 *   dir       asc (default) | desc
 *   page      1 (default) .. 1000
 *   pageSize  1 .. 100 (default 50)
 *
 * Response: `{ data: StaffHourEntry[], meta: { page, pageSize, hasNext, hasPrevious } }`.
 * `data` keeps its earlier shape. Order: the chosen field, then submission time, then id.
 * Unknown parameters or values -> 400.
 */
const params = z.object({ slug: z.string().min(1).max(100), cohortId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/cohorts/[cohortId]/hours",
    params,
    query: reviewQueueQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "hours:approve", required: true },
  },
  async ({ user, org, params, query }) => {
    const page = await listReviewQueue({ user, org, role: org.role }, params.cohortId, query);
    return withMeta(page.entries, {
      page: page.page,
      pageSize: page.pageSize,
      hasNext: page.hasNext,
      hasPrevious: page.hasPrevious,
    });
  },
);
