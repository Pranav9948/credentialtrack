import { z } from "zod";
import { withProgressRefresh } from "@/server/realtime/publisher";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { approveSchema, reviewHours } from "@/server/training/hours";

/**
 * POST /api/v1/orgs/{slug}/hours/{entryId}/approve   (hours:approve)
 *      Body {} or { "note": "..." }. 403 for your own entry; 422 if not submitted.
 */
const params = z.object({ slug: z.string().min(1).max(100), entryId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/hours/[entryId]/approve",
    params,
    body: approveSchema,
    org: { slug: ({ params }) => params.slug, permission: "hours:approve", required: true },
  },
  async ({ user, org, params, body }) =>
    withProgressRefresh(
      { user, org },
      await reviewHours({ user, org }, params.entryId, "approved", body.note ?? null),
    ),
);
