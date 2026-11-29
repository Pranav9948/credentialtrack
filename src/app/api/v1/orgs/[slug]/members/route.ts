import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { listMembersForApi, memberListQuerySchema } from "@/server/orgs/members";

/**
 * GET /api/v1/orgs/{slug}/members?role=learner   (members:view: owner, admin, coordinator,
 * assessor; learners get 403). Returns [{ userId, name, email, role, status }], e.g. to find the
 * userId for POST /cohorts/{cohortId}/enrollments. Organization verified by apiRoute; RLS applies.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/members",
    params,
    query: memberListQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "members:view", required: true },
  },
  async ({ user, org, query }) => listMembersForApi({ user, org }, query.role),
);
