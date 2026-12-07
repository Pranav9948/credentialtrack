import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { NotFoundError, RateLimitedError, UnavailableError } from "@/server/errors";
import { downloadExport, exportDownloadLimiter } from "@/server/exports/download";

/**
 * GET /api/v1/orgs/{slug}/report-exports/{exportId}/download   (any member)    Stage 12.9
 *
 * A short-lived download link for one of the caller's OWN exports (CSV, PDF or evidence-pack
 * ZIP): the same service, shared rate limit, fresh database authorization (requester only - R2)
 * and audit as the browser route (docs/stage-12.9-design.md §3, §11). Response:
 * `{ data: { url, expiresAt } }` - the link expires after 5 minutes or at the export's expiry,
 * whichever is first; it is returned only after its audit row is recorded.
 *
 * Every inaccessible export answers the SAME `404 "Export not found."` (unknown or malformed id,
 * another organization's, someone else's, expired, not ready, file missing). 429 at the rate
 * limit; 503 when storage, the database or the limiter is unavailable. No query parameters are
 * accepted. Never the storage key; the link itself is never logged.
 */
const params = z.object({ slug: z.string().min(1).max(100), exportId: z.string().max(100) });
const query = z.object({}).strict();

const NOT_FOUND = "Export not found.";
const LIMITED = "Too many downloads. Please wait a few minutes and try again.";
const BUSY = "Downloads are temporarily unavailable. Please try again in a few minutes.";

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/report-exports/[exportId]/download",
    params,
    query,
    // Every member role; the database decides who may download what.
    org: { slug: ({ params }) => params.slug, permission: "org:view", required: true },
  },
  async ({ user, org, params }) => {
    if (!exportDownloadLimiter.take(user.id)) throw new RateLimitedError(LIMITED);
    const result = await downloadExport({ user, org, role: org.role }, params.exportId);
    if (result.ok) return { url: result.link.url, expiresAt: result.link.expiresAt };
    if (result.refusal === "rate_limited") throw new RateLimitedError(LIMITED);
    if (result.refusal === "unavailable") throw new UnavailableError(BUSY);
    throw new NotFoundError(NOT_FOUND);
  },
);
