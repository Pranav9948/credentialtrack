import { z } from "zod";
import { withProgressRefresh } from "@/server/realtime/publisher";
import { apiRoute, withStatus } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { listMyHours, logHours, logHoursSchema } from "@/server/training/hours";

/**
 * GET  /api/v1/orgs/{slug}/my/enrollments/{enrollmentId}/hours   (hours:submit-own)
 *      The learner's own entries + { approvedMinutes, pendingMinutes } (pending = submitted).
 * POST /api/v1/orgs/{slug}/my/enrollments/{enrollmentId}/hours   (hours:submit-own)
 *      { activityDate, minutes, description } -> 201. 404 not the caller's enrollment (or from an
 *      earlier membership); 422 enrollment/cohort not active or date outside the rule.
 */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/hours",
    params,
    org: { slug: ({ params }) => params.slug, permission: "hours:submit-own", required: true },
  },
  async ({ user, org, params }) => listMyHours({ user, org }, params.enrollmentId),
);

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/hours",
    params,
    body: logHoursSchema,
    org: { slug: ({ params }) => params.slug, permission: "hours:submit-own", required: true },
  },
  async ({ user, org, params, body }) =>
    withProgressRefresh(
      { user, org },
      withStatus(201, await logHours({ user, org }, params.enrollmentId, body)),
    ),
);
