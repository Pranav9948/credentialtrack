import { z } from "zod";
import { withProgressRefresh } from "@/server/realtime/publisher";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { completeEnrollment } from "@/server/training/enrollments";

/**
 * POST /api/v1/orgs/{slug}/enrollments/{enrollmentId}/complete   (learners:enroll)
 * No body. 422 if the enrollment is not active.
 */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/enrollments/[enrollmentId]/complete",
    params,
    org: { slug: ({ params }) => params.slug, permission: "learners:enroll", required: true },
  },
  async ({ user, org, params }) =>
    withProgressRefresh(
      { user, org },
      await completeEnrollment({ user, org }, params.enrollmentId),
    ),
);
