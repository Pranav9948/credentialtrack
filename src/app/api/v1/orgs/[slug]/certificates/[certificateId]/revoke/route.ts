import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { revocationReasonSchema, revokeCertificate } from "@/server/training/certificates";
import { idParam } from "@/server/training/common";

/**
 * POST /api/v1/orgs/{slug}/certificates/{certificateId}/revoke   (certificates:issue)
 * Body: { "reason": "..." } (required; 5-500 characters, one line).                Stage 11.10
 *
 * Revokes the certificate permanently - the same service as the staff page (Stage 11.9), so
 * app.revoke_certificate checks the role, organization and reason again, locks the row and
 * writes the audit event. 409 if already revoked (nothing is changed); 422 for a reason the
 * database refuses; 403 for assessors and learners; 404 for an unknown or another
 * organization's certificate. Response: `{ data: { id, number, revokedAt } }`.
 */
const params = z.object({ slug: z.string().min(1).max(100), certificateId: idParam });
const body = z.object({ reason: revocationReasonSchema });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/certificates/[certificateId]/revoke",
    params,
    body,
    org: { slug: ({ params }) => params.slug, permission: "certificates:issue", required: true },
  },
  async ({ user, org, params, body }) =>
    revokeCertificate({ user, org, role: org.role }, params.certificateId, body.reason),
);
