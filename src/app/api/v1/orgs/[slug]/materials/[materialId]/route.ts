import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { getMaterial, updateMaterial, updateMaterialSchema } from "@/server/training/materials";

/**
 * GET   /api/v1/orgs/{slug}/materials/{materialId}   (programs:view)     Stage 9.4
 *       The material's metadata - never a storage key or a download link.
 * PATCH /api/v1/orgs/{slug}/materials/{materialId}   (programs:manage)
 *       Body: { title?, description? }. Nothing else can change.
 */
const params = z.object({ slug: z.string().min(1).max(100), materialId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/materials/[materialId]",
    params,
    org: { slug: ({ params }) => params.slug, permission: "programs:view", required: true },
  },
  async ({ user, org, params }) => getMaterial({ user, org }, params.materialId),
);

export const PATCH = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/materials/[materialId]",
    params,
    body: updateMaterialSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params, body }) => updateMaterial({ user, org }, params.materialId, body),
);
