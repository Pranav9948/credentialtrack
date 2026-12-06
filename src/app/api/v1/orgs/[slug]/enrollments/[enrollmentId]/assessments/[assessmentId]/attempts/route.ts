import { z } from "zod";
import { apiRoute, withStatus } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { recordAttempt, recordAttemptSchema } from "@/server/training/assessment-attempts";

/**
 * POST /api/v1/orgs/{slug}/enrollments/{enrollmentId}/assessments/{assessmentId}/attempts
 *      (assessments:conduct; assessors only as active cohort trainers)              Stage 11.3
 *   { scores: [{ criterionId, points }], note? } - points only: PostgreSQL calculates totals,
 *   score and pass/fail. 201 | 403 not allowed / self | 404 | 409 simultaneous | 422 rules.
 */
const params = z.object({
  slug: z.string().min(1).max(100),
  enrollmentId: idParam,
  assessmentId: idParam,
});

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/enrollments/[enrollmentId]/assessments/[assessmentId]/attempts",
    params,
    body: recordAttemptSchema,
    org: { slug: ({ params }) => params.slug, permission: "assessments:conduct", required: true },
  },
  async ({ user, org, params, body }) =>
    withStatus(
      201,
      await recordAttempt(
        { user, org, role: org.role },
        params.enrollmentId,
        params.assessmentId,
        body,
      ),
    ),
);
