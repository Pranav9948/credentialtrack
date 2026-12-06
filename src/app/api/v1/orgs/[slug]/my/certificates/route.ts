import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { listMyOrgCertificates } from "@/server/training/certificate-register";

/**
 * GET /api/v1/orgs/{slug}/my/certificates   (records:view-own - learners)          Stage 11.10
 *
 * The signed-in learner's OWN certificates in this organization, newest first - the same
 * loader as the My certificates page. The database selects by the session user; there is no
 * parameter that could name another learner. Each item: number, title, programName,
 * organizationName, issuedAt, expiresAt, revokedAt, state, expiryWindow, daysRemaining and
 * downloadUrl (null when the PDF may not be downloaded now, e.g. revoked). No internal ids
 * besides the one inside downloadUrl; never verification codes or storage keys.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/my/certificates",
    params,
    org: { slug: ({ params }) => params.slug, permission: "records:view-own", required: true },
  },
  async ({ user, org }) => {
    const certificates = await listMyOrgCertificates({ user, org, role: org.role });
    return certificates.map(({ id, canDownload, ...c }) => ({
      ...c,
      organizationName: org.name,
      downloadUrl: canDownload
        ? `/api/v1/orgs/${encodeURIComponent(org.slug)}/certificates/${encodeURIComponent(id)}/download`
        : null,
    }));
  },
);
