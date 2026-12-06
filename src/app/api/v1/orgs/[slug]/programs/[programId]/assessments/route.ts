import { z } from "zod";
import { apiRoute, withStatus } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import {
  assessmentCreateSchema,
  createAssessment,
  listAssessments,
} from "@/server/training/assessments";

/**
 * GET  /api/v1/orgs/{slug}/programs/{programId}/assessments   (programs:view)
 * POST /api/v1/orgs/{slug}/programs/{programId}/assessments   (programs:manage)   Stage 11.2
 *   { title, description?, courseId?, passMark, maxAttempts, criteria: [{ name, maxPoints }] }
 *   201 created | 404 program | 409 duplicate title | 422 rule (archived program, course, ...)
 * The database function decides again (owner/admin/coordinator of the current organization).
 */
const params = z.object({ slug: z.string().min(1).max(100), programId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/programs/[programId]/assessments",
    params,
    org: { slug: ({ params }) => params.slug, permission: "programs:view", required: true },
  },
  async ({ user, org, params }) => listAssessments({ user, org }, params.programId),
);

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/programs/[programId]/assessments",
    params,
    body: assessmentCreateSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params, body }) =>
    withStatus(201, await createAssessment({ user, org }, params.programId, body)),
);
