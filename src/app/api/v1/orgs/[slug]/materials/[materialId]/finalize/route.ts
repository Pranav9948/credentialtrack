import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { idParam } from "@/server/training/common";
import { finalizeSchema, finalizeUpload } from "@/server/training/materials";

/**
 * POST /api/v1/orgs/{slug}/materials/{materialId}/finalize   (programs:manage)   Stage 9.4
 * Body: {} or { "replacesMaterialId": "<old material>" } (for a replacement).
 * "I have uploaded the file." The server checks the stored file itself and answers with the
 * material: "available" (verified, SHA-256 recorded; a replaced material is archived in the same
 * step), "rejected" (rejectionReason) or "processing" (another request is checking it - ask
 * again). 422 if no file has arrived yet. Safe to repeat.
 */
const params = z.object({ slug: z.string().min(1).max(100), materialId: idParam });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/materials/[materialId]/finalize",
    params,
    body: finalizeSchema,
    org: { slug: ({ params }) => params.slug, permission: "programs:manage", required: true },
  },
  async ({ user, org, params, body }) => finalizeUpload({ user, org }, params.materialId, body),
);
