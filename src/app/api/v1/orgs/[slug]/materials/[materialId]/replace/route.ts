import { z } from "zod";
import { apiRoute, withStatus } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { replaceMaterial, replaceMaterialSchema } from "@/server/training/materials";

/**
 * POST /api/v1/orgs/{slug}/materials/{materialId}/replace   (programs:manage)   Stage 9.4
 * Body: { title?, description?, file: { name, type, size } }. Creates a NEW pending material for
 * the new file; the old one STAYS AVAILABLE. Then upload the new file and call
 * POST .../materials/{newId}/finalize with { "replacesMaterialId": "{materialId}" }: only when
 * the new file is verified is the old one archived. 201 { material, replacesMaterialId };
 * 200 with the same pending replacement when the request is repeated.
 */
const params = z.object({ slug: z.string().min(1).max(100), materialId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/materials/[materialId]/replace",
    params,
    body: replaceMaterialSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params, body }) => {
    const { material, replacesMaterialId, created } = await replaceMaterial(
      { user, org },
      params.materialId,
      body,
    );
    const data = { material, replacesMaterialId };
    return created ? withStatus(201, data) : data;
  },
);
