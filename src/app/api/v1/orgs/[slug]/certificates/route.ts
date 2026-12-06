import { z } from "zod";
import { apiRoute, withMeta } from "@/server/api/handler";
import {
  getCertificateRegister,
  registerQuerySchema,
} from "@/server/training/certificate-register";

/**
 * GET /api/v1/orgs/{slug}/certificates   (certificates:issue - owner, admin, coordinator)
 *
 * The certificate register - the SAME loader and rules as the register page (Stage 11.10):
 * filtered, sorted and paged in PostgreSQL, which checks the role and organization again.
 *
 *   status       all (default) | valid | expiring_30 | expiring_60 | expiring_90 | expired |
 *                revoked | no_expiry      (a revoked certificate only matches all / revoked)
 *   program      program id
 *   learner      holder name or email contains (1-100 characters)
 *   number       certificate number contains (1-40 characters)
 *   issuedFrom, issuedTo, expiresFrom, expiresTo   YYYY-MM-DD, UTC days, inclusive
 *   sort         issued_desc (default) | issued_asc | expiry_asc | number_asc | holder_asc
 *   page         1.. (offset at most 100,000)      pageSize   1..100 (default 25)
 *
 * Response: `{ data: RegisterItem[], meta: { page, pageSize, total, hasNext, hasPrevious } }`.
 * Order: the chosen field, then newest issue, then id (stable). Unknown parameters or invalid
 * values -> 400 with fieldErrors. Never verification codes, storage keys or reasons.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/certificates",
    params,
    query: registerQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "certificates:issue", required: true },
  },
  async ({ user, org, query }) => {
    const page = await getCertificateRegister({ user, org, role: org.role }, query);
    return withMeta(page.items, {
      page: page.query.page,
      pageSize: page.query.pageSize,
      total: page.total,
      hasNext: page.hasNext,
      hasPrevious: page.hasPrevious,
    });
  },
);
