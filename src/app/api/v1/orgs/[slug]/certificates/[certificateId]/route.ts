import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { NotFoundError } from "@/server/errors";
import { getCertificateDetail } from "@/server/training/certificate-register";
import { idParam } from "@/server/training/common";

/**
 * GET /api/v1/orgs/{slug}/certificates/{certificateId}   (certificates:issue)        Stage 11.10
 *
 * One certificate for staff: details, revocation (date, who, reason - managers only, as on the
 * staff page), whether the PDF was generated, and its history (action, time, actor name).
 * Never the verification code or the storage key. 404 for an unknown certificate and for
 * another organization's certificate alike.
 */
const params = z.object({ slug: z.string().min(1).max(100), certificateId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/certificates/[certificateId]",
    params,
    org: { slug: ({ params }) => params.slug, permission: "certificates:issue", required: true },
  },
  async ({ user, org, params }) => {
    const detail = await getCertificateDetail({ user, org, role: org.role }, params.certificateId);
    if (!detail) throw new NotFoundError("Certificate not found.");
    return detail;
  },
);
