import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { listMyAssessments } from "@/server/training/assessments";

/**
 * GET /api/v1/orgs/{slug}/my/enrollments/{enrollmentId}/assessments   (records:view-own)
 * The calling learner's active assessments for one of THEIR enrollments (app.my_assessments):
 * title, pass mark, attempts allowed, possible points, criteria. 404 for anyone else's.
 */
const params = z.object({ slug: z.string().min(1).max(100), enrollmentId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/assessments",
    params,
    org: { slug: ({ params }) => params.slug, permission: "records:view-own", required: true },
  },
  async ({ user, org, params }) => listMyAssessments({ user, org }, params.enrollmentId),
);
