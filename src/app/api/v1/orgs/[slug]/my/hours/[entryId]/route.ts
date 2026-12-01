import { z } from "zod";
import { withProgressRefresh } from "@/server/realtime/publisher";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { editHoursSchema, editMyHours } from "@/server/training/hours";

/**
 * PATCH /api/v1/orgs/{slug}/my/hours/{entryId}   (hours:submit-own)
 *       { activityDate?, minutes?, description? } - only while the entry is submitted and the
 *       enrollment and cohort are active (422 otherwise).
 */
const params = z.object({ slug: z.string().min(1).max(100), entryId: idParam });

export const PATCH = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/hours/[entryId]",
    params,
    body: editHoursSchema,
    org: { slug: ({ params }) => params.slug, permission: "hours:submit-own", required: true },
  },
  async ({ user, org, params, body }) =>
    withProgressRefresh({ user, org }, await editMyHours({ user, org }, params.entryId, body)),
);
