import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { getMe } from "@/server/users/me";

/**
 * GET /api/v1/me            -> the signed-in user and their organizations
 * GET /api/v1/me?org=<slug> -> also `activeOrganization`, checked with the Stage 5 rules
 *                              (active membership, organization not suspended)
 *
 * 401 not signed in | 404 unknown organization or not a member | 403 organization suspended
 * 400 invalid query (unknown parameters are rejected)
 */
const meQuerySchema = z
  .object({
    org: z
      .string({ message: "Invalid organization." })
      .min(1, { message: "Invalid organization." })
      .max(100, { message: "Invalid organization." })
      .optional(),
  })
  .strict();

export const GET = apiRoute(
  {
    route: "/api/v1/me",
    query: meQuerySchema,
    // Every role has org:view; Platform Admins who are not members get 404 like anyone else.
    org: { slug: ({ query }) => query.org, permission: "org:view" },
  },
  async ({ user, org }) => getMe(user.id, org),
);
