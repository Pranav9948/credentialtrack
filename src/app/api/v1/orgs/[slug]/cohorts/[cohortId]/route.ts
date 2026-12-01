import { z } from "zod";
import { withProgressRefresh } from "@/server/realtime/publisher";
import { apiRoute } from "@/server/api/handler";
import { cohortUpdateSchema, getCohort, updateCohort } from "@/server/training/cohorts";
import { idParam } from "@/server/training/common";

/**
 * GET   /api/v1/orgs/{slug}/cohorts/{cohortId}   (cohorts:view)
 * PATCH /api/v1/orgs/{slug}/cohorts/{cohortId}   (cohorts:manage)
 *       name / startDate / endDate / status. Status: planned -> active | cancelled,
 *       active -> completed | cancelled. Completed and cancelled cohorts are frozen (422).
 */
const params = z.object({ slug: z.string().min(1).max(100), cohortId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/cohorts/[cohortId]",
    params,
    org: { slug: ({ params }) => params.slug, permission: "cohorts:view", required: true },
  },
  async ({ user, org, params }) => getCohort({ user, org }, params.cohortId),
);

export const PATCH = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/cohorts/[cohortId]",
    params,
    body: cohortUpdateSchema,
    org: { slug: ({ params }) => params.slug, permission: "cohorts:manage", required: true },
  },
  async ({ user, org, params, body }) =>
    withProgressRefresh({ user, org }, await updateCohort({ user, org }, params.cohortId, body)),
);
