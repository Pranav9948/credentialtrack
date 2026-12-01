import { z } from "zod";
import { withProgressRefresh } from "@/server/realtime/publisher";
import { apiRoute, withStatus } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import {
  enrollLearner,
  enrollSchema,
  enrollmentListQuerySchema,
  listCohortEnrollments,
} from "@/server/training/enrollments";

/**
 * GET  /api/v1/orgs/{slug}/cohorts/{cohortId}/enrollments?status=   (enrollments:view)
 * POST /api/v1/orgs/{slug}/cohorts/{cohortId}/enrollments  { userId } (learners:enroll)
 *   404 not a member | 422 not a learner, cohort not open, program archived | 409 already enrolled
 */
const params = z.object({ slug: z.string().min(1).max(100), cohortId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/cohorts/[cohortId]/enrollments",
    params,
    query: enrollmentListQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "enrollments:view", required: true },
  },
  async ({ user, org, params, query }) =>
    listCohortEnrollments({ user, org }, params.cohortId, query.status),
);

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/cohorts/[cohortId]/enrollments",
    params,
    body: enrollSchema,
    org: { slug: ({ params }) => params.slug, permission: "learners:enroll", required: true },
  },
  async ({ user, org, params, body }) =>
    withProgressRefresh(
      { user, org },
      withStatus(201, await enrollLearner({ user, org }, params.cohortId, body)),
    ),
);
