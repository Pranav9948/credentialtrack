import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { archiveMaterial } from "@/server/training/materials";

/**
 * POST /api/v1/orgs/{slug}/materials/{materialId}/archive   (programs:manage)   Stage 9.4
 * Hides an available material from learners. Record and file are kept. Safe to repeat.
 */
const params = z.object({ slug: z.string().min(1).max(100), materialId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/materials/[materialId]/archive",
    params,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params }) => archiveMaterial({ user, org }, params.materialId),
);
