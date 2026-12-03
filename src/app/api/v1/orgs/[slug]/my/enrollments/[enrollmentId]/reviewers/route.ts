import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { listReviewerOptions } from "@/server/training/hours";

/**
 * GET /api/v1/orgs/{slug}/my/enrollments/{enrollmentId}/reviewers   (hours:submit-own) Stage 10.4
 * The reviewers a learner may choose when logging hours on their OWN enrollment: the cohort's
 * active trainers ([{ userId, name }]). Empty for anything else.
 */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/reviewers",
    params,
    org: { slug: ({ params }) => params.slug, permission: "hours:submit-own", required: true },
  },
  async ({ user, org, params }) => listReviewerOptions({ user, org }, params.enrollmentId),
);
