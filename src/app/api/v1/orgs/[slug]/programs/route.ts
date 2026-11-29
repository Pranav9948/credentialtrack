import { z } from "zod";
import { apiRoute, withStatus } from "@/server/api/handler";
import {
  createProgram,
  listPrograms,
  programCreateSchema,
  programListQuerySchema,
} from "@/server/training/programs";

/**
 * GET  /api/v1/orgs/{slug}/programs?status=active|archived|all   (programs:view)
 * POST /api/v1/orgs/{slug}/programs                              (programs:manage)
 *
 * The organization comes from the verified Stage 5 check (active membership, organization
 * not suspended, role has the permission) - never from the slug directly.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/programs",
    params,
    query: programListQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:view", required: true },
  },
  async ({ user, org, query }) => listPrograms({ user, org }, query.status),
);

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/programs",
    params,
    body: programCreateSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, body }) => withStatus(201, await createProgram({ user, org }, body)),
);
