import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { listMyAttempts } from "@/server/training/assessment-attempts";

/**
 * GET /api/v1/orgs/{slug}/my/enrollments/{enrollmentId}/assessment-attempts (records:view-own)
 * The calling learner's own results (app.my_assessment_attempts): points per criterion, score,
 * pass/fail, voided or not - no assessor notes. 404 for anyone else's enrollment.  Stage 11.3
 */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/assessment-attempts",
    params,
    org: { slug: ({ params }) => params.slug, permission: "records:view-own", required: true },
  },
  async ({ user, org, params }) => listMyAttempts({ user, org }, params.enrollmentId),
);
