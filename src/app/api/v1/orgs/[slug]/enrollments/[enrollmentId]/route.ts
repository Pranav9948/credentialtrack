import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { getEnrollment } from "@/server/training/enrollments";

/** GET /api/v1/orgs/{slug}/enrollments/{enrollmentId}   (enrollments:view) */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/enrollments/[enrollmentId]",
    params,
    org: { slug: ({ params }) => params.slug, permission: "enrollments:view", required: true },
  },
  async ({ user, org, params }) => getEnrollment({ user, org }, params.enrollmentId),
);
