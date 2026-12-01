import { z } from "zod";
import { withProgressRefresh } from "@/server/realtime/publisher";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { withdrawMyHours } from "@/server/training/hours";

/** POST /api/v1/orgs/{slug}/my/hours/{entryId}/withdraw   (hours:submit-own). No body. */
const params = z.object({ slug: z.string().min(1).max(100), entryId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/hours/[entryId]/withdraw",
    params,
    org: { slug: ({ params }) => params.slug, permission: "hours:submit-own", required: true },
  },
  async ({ user, org, params }) =>
    withProgressRefresh({ user, org }, await withdrawMyHours({ user, org }, params.entryId)),
);
