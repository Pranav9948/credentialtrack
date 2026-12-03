import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { assignReviewer, assignReviewerSchema } from "@/server/training/hours";

/**
 * POST /api/v1/orgs/{slug}/hours/{entryId}/reviewer   (cohorts:manage - coordinators and above)
 * Body: { "reviewerUserId": "<active trainer of the cohort>" | null }.     Stage 10.4
 * (Re)assigns the reviewer of a SUBMITTED entry, or clears it. Assigning does not limit who may
 * review. 422 if the person is not an active trainer of the cohort or the entry was reviewed.
 */
const params = z.object({ slug: z.string().min(1).max(100), entryId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/hours/[entryId]/reviewer",
    params,
    body: assignReviewerSchema,
    org: { slug: ({ params }) => params.slug, permission: "cohorts:manage", required: true },
  },
  async ({ user, org, params, body }) =>
    assignReviewer({ user, org }, params.entryId, body.reviewerUserId),
);
