import { z } from "zod";
import { apiRoute, withStatus } from "@/server/api/handler";
import { createMaterial, createMaterialSchema } from "@/server/training/materials";

/**
 * POST /api/v1/orgs/{slug}/materials   (programs:manage)            Stage 9.4
 * Body: { courseId, moduleId?, title, description?, file: { name, type, size } }
 * Creates the material record and reserves its size (pending_upload). 201 when created; 200
 * with the SAME material when an identical upload is still open (no second reservation).
 * Next: POST .../materials/{id}/upload for the upload form. Never returns a storage key or link.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/materials",
    params,
    body: createMaterialSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, body }) => {
    const { material, created } = await createMaterial({ user, org }, body);
    return created ? withStatus(201, material) : material;
  },
);
