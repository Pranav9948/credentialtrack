import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { listEnrollmentAssessments } from "@/server/training/assessment-attempts";

/**
 * GET /api/v1/orgs/{slug}/enrollments/{enrollmentId}/assessments   (enrollments:view)  Stage 11.3
 * A learner's assessments with every attempt (scores, notes, void details) - staff only.
 */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/enrollments/[enrollmentId]/assessments",
    params,
    org: { slug: ({ params }) => params.slug, permission: "enrollments:view", required: true },
  },
  async ({ user, org, params }) =>
    listEnrollmentAssessments({ user, org, role: org.role }, params.enrollmentId),
);
