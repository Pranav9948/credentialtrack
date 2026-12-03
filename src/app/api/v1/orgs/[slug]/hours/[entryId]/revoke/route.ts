import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { revokeApproval, revokeApprovalSchema } from "@/server/training/hours";

/**
 * POST /api/v1/orgs/{slug}/hours/{entryId}/revoke   (cohorts:manage - coordinators and above)
 * Body: { "reason": "..." } (required).                                     Stage 10.5
 * Takes back an APPROVED entry: status "revoked", kept as history, no longer counted. 422 if the
 * entry is not approved; 403 for assessors and learners.
 */
const params = z.object({ slug: z.string().min(1).max(100), entryId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/hours/[entryId]/revoke",
    params,
    body: revokeApprovalSchema,
    org: { slug: ({ params }) => params.slug, permission: "cohorts:manage", required: true },
  },
  async ({ user, org, params, body }) => revokeApproval({ user, org }, params.entryId, body.reason),
);
