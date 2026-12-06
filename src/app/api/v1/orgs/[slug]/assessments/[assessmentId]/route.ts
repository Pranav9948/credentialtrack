import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import {
  assessmentUpdateSchema,
  getAssessment,
  updateAssessment,
} from "@/server/training/assessments";

/**
 * GET   /api/v1/orgs/{slug}/assessments/{assessmentId}   (programs:view) - with criteria
 * PATCH /api/v1/orgs/{slug}/assessments/{assessmentId}   (programs:manage)   Stage 11.2
 *   { title?, description?, courseId?, passMark?, maxAttempts? } - only the given fields change
 */
const params = z.object({ slug: z.string().min(1).max(100), assessmentId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/assessments/[assessmentId]",
    params,
    org: { slug: ({ params }) => params.slug, permission: "programs:view", required: true },
  },
  async ({ user, org, params }) => getAssessment({ user, org }, params.assessmentId),
);

export const PATCH = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/assessments/[assessmentId]",
    params,
    body: assessmentUpdateSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params, body }) => updateAssessment({ user, org }, params.assessmentId, body),
);
