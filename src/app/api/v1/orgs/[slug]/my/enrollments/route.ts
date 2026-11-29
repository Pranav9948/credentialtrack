import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { listMyEnrollments } from "@/server/training/enrollments";

/**
 * GET /api/v1/orgs/{slug}/my/enrollments   (records:view-own: learners)
 * The learner's own enrollment history (every status). cohort/program are filled in only for
 * active or completed enrollments of their current membership; otherwise null.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/enrollments",
    params,
    org: { slug: ({ params }) => params.slug, permission: "records:view-own", required: true },
  },
  async ({ user, org }) => listMyEnrollments({ user, org }),
);
