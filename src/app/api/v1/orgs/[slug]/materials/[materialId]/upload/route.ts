import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { startUpload } from "@/server/training/materials";

/**
 * POST /api/v1/orgs/{slug}/materials/{materialId}/upload   (programs:manage)   Stage 9.4
 * A 10-minute upload form for a pending material: { material, upload: { method, url, fields,
 * expiresAt } }. Send `fields` first, then the file as "file". Exactly the reserved size and
 * type; the storage location is fixed by the server (never a storage key in the response).
 */
const params = z.object({ slug: z.string().min(1).max(100), materialId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/materials/[materialId]/upload",
    params,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params }) => startUpload({ user, org }, params.materialId),
);
