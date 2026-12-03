import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { hoursListQuerySchema, listCohortHours } from "@/server/training/hours";

/**
 * GET /api/v1/orgs/{slug}/cohorts/{cohortId}/hours?status=&assigned=me   (hours:approve)
 *     Review queue (default: submitted), oldest first. assigned=me (Stage 10.4): only entries
 *     whose effective reviewer is the caller.
 */
const params = z.object({ slug: z.string().min(1).max(100), cohortId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/cohorts/[cohortId]/hours",
    params,
    query: hoursListQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "hours:approve", required: true },
  },
  async ({ user, org, params, query }) =>
    listCohortHours({ user, org }, params.cohortId, query.status, {
      assignedToMe: query.assigned === "me",
    }),
);
