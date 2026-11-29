import { z } from "zod";
import { apiRoute, withStatus } from "@/server/api/handler";
import { cohortCreateSchema, createCohort, listCohorts } from "@/server/training/cohorts";
import { idParam } from "@/server/training/common";

/**
 * GET  /api/v1/orgs/{slug}/programs/{programId}/cohorts   (cohorts:view)
 * POST /api/v1/orgs/{slug}/programs/{programId}/cohorts   (cohorts:manage)
 *      { "name", "startDate": "YYYY-MM-DD", "endDate": "YYYY-MM-DD", "status"?: planned|active }
 * Archived programs cannot receive new cohorts (422).
 */
const params = z.object({ slug: z.string().min(1).max(100), programId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/programs/[programId]/cohorts",
    params,
    org: { slug: ({ params }) => params.slug, permission: "cohorts:view", required: true },
  },
  async ({ user, org, params }) => listCohorts({ user, org }, params.programId),
);

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/programs/[programId]/cohorts",
    params,
    body: cohortCreateSchema,
    org: { slug: ({ params }) => params.slug, permission: "cohorts:manage", required: true },
  },
  async ({ user, org, params, body }) =>
    withStatus(201, await createCohort({ user, org }, params.programId, body)),
);
