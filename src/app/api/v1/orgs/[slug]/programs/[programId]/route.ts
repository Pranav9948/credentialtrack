import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { getProgram, programUpdateSchema, updateProgram } from "@/server/training/programs";

/**
 * GET   /api/v1/orgs/{slug}/programs/{programId}   (programs:view)
 * PATCH /api/v1/orgs/{slug}/programs/{programId}   (programs:manage)
 *       e.g. { "name": "..." }  or archive: { "status": "archived" }  unarchive: { "status": "active" }
 * Another organization's program id answers 404, exactly like an id that does not exist.
 */
const params = z.object({ slug: z.string().min(1).max(100), programId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/programs/[programId]",
    params,
    org: { slug: ({ params }) => params.slug, permission: "programs:view", required: true },
  },
  async ({ user, org, params }) => getProgram({ user, org }, params.programId),
);

export const PATCH = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/programs/[programId]",
    params,
    body: programUpdateSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params, body }) => updateProgram({ user, org }, params.programId, body),
);
