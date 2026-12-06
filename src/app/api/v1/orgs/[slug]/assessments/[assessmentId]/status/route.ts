import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { assessmentStatusSchema, setAssessmentStatus } from "@/server/training/assessments";

/**
 * POST /api/v1/orgs/{slug}/assessments/{assessmentId}/status   (programs:manage)   Stage 11.2
 *   { status: "archived" | "active" } - archive (history kept) or reactivate.
 */
const params = z.object({ slug: z.string().min(1).max(100), assessmentId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/assessments/[assessmentId]/status",
    params,
    body: assessmentStatusSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params, body }) =>
    setAssessmentStatus({ user, org }, params.assessmentId, body.status),
);
