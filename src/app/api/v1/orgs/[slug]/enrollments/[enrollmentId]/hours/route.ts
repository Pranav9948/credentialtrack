import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { hoursListQuerySchema, listEnrollmentHours } from "@/server/training/hours";

/**
 * GET /api/v1/orgs/{slug}/enrollments/{enrollmentId}/hours?status=   (enrollments:view)
 *     All entries of the enrollment + totals (always over the whole enrollment).
 */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/enrollments/[enrollmentId]/hours",
    params,
    query: hoursListQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "enrollments:view", required: true },
  },
  async ({ user, org, params, query }) =>
    listEnrollmentHours({ user, org }, params.enrollmentId, query.status),
);
