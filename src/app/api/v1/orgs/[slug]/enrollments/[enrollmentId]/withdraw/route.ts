import { z } from "zod";
import { withProgressRefresh } from "@/server/realtime/publisher";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { withdrawEnrollment, withdrawSchema } from "@/server/training/enrollments";

/**
 * POST /api/v1/orgs/{slug}/enrollments/{enrollmentId}/withdraw   (learners:enroll)
 * Body: {} or { "note": "..." }. The reason is recorded as "staff" by the database.
 * 422 if the enrollment is already completed or withdrawn.
 */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/enrollments/[enrollmentId]/withdraw",
    params,
    body: withdrawSchema,
    org: { slug: ({ params }) => params.slug, permission: "learners:enroll", required: true },
  },
  async ({ user, org, params, body }) =>
    withProgressRefresh(
      { user, org },
      await withdrawEnrollment({ user, org }, params.enrollmentId, body),
    ),
);
