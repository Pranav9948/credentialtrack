import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { NotFoundError, RateLimitedError } from "@/server/errors";
import {
  certificateDownloadLimiter,
  downloadCertificate,
} from "@/server/training/certificate-documents";
import { idParam } from "@/server/training/common";

/**
 * GET /api/v1/orgs/{slug}/certificates/{certificateId}/download   (any member)    Stage 11.10
 *
 * A short-lived download link for the certificate PDF - the same service and rules as the
 * page's download route (Stage 11.7): the database decides every time (managers: any
 * certificate; the learner: their own unless revoked; assessors: never), generates the PDF on
 * the first download and writes the audit event. Response:
 * `{ data: { url, expiresAt } }`. Refusals look alike: 404 "Certificate not found." for no
 * such certificate, another organization's, another learner's or a revoked one for a learner.
 * 429 at the per-user burst limit; 503 when file storage is off. Never the storage key or code.
 */
const params = z.object({ slug: z.string().min(1).max(100), certificateId: idParam });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/certificates/[certificateId]/download",
    params,
    // Every member role; the database decides who may download what.
    org: { slug: ({ params }) => params.slug, permission: "org:view", required: true },
  },
  async ({ user, org, params }) => {
    if (!certificateDownloadLimiter.take(user.id)) {
      throw new RateLimitedError("Too many downloads. Please wait a few minutes and try again.");
    }
    const result = await downloadCertificate({ user, org, role: org.role }, params.certificateId);
    if (!result.ok) throw new NotFoundError("Certificate not found.");
    return { url: result.link.url, expiresAt: result.link.expiresAt };
  },
);
