import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { voidAttempt, voidAttemptSchema } from "@/server/training/assessment-attempts";

/**
 * POST /api/v1/orgs/{slug}/assessment-attempts/{attemptId}/void   (cohorts:manage)  Stage 11.3
 *   { reason } - required. The attempt and its scores stay as history; it stops counting.
 */
const params = z.object({ slug: z.string().min(1).max(100), attemptId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/assessment-attempts/[attemptId]/void",
    params,
    body: voidAttemptSchema,
    org: { slug: ({ params }) => params.slug, permission: "cohorts:manage", required: true },
  },
  async ({ user, org, params, body }) =>
    voidAttempt({ user, org, role: org.role }, params.attemptId, body.reason),
);
