import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { assessmentCriteriaSchema, replaceAssessmentCriteria } from "@/server/training/assessments";

/**
 * PUT /api/v1/orgs/{slug}/assessments/{assessmentId}/criteria   (programs:manage)   Stage 11.2
 *   { criteria: [{ name, maxPoints }, ...] } - replaces ALL criteria (1-50, different names).
 *   From Stage 11.3 only while the assessment has no attempts.
 */
const params = z.object({ slug: z.string().min(1).max(100), assessmentId: idParam });

export const PUT = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/assessments/[assessmentId]/criteria",
    params,
    body: assessmentCriteriaSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params, body }) =>
    replaceAssessmentCriteria({ user, org }, params.assessmentId, body.criteria),
);
