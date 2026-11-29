import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { getHourEntry } from "@/server/training/hours";

/** GET /api/v1/orgs/{slug}/hours/{entryId}   (enrollments:view) */
const params = z.object({ slug: z.string().min(1).max(100), entryId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/hours/[entryId]",
    params,
    org: { slug: ({ params }) => params.slug, permission: "enrollments:view", required: true },
  },
  async ({ user, org, params }) => getHourEntry({ user, org }, params.entryId),
);
