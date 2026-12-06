import { NextResponse, type NextRequest } from "next/server";
import { readSession } from "@/server/auth/session";
import { evaluateOrgAccess } from "@/server/authz/org-access";
import { UnavailableError } from "@/server/errors";
import {
  certificateDownloadLimiter,
  downloadCertificate,
} from "@/server/training/certificate-documents";
import { idParam } from "@/server/training/common";

/**
 * GET /org/{slug}/certificates/{certificateId}/download   (Stage 11.7)
 *
 * Downloads a certificate PDF: checks the session, the organization membership and - in the
 * database, every time - whether this person may download this certificate now (managers: any;
 * the learner: their own unless revoked; assessors: never). The PDF is generated and stored on
 * the first download. Then it redirects to a 5-minute download link. The storage key and the
 * verification code never appear in the response.
 *
 * Refusals are deliberately alike: 404 for "no such organization / not a member / no such
 * certificate / another organization's certificate / not yours to download"; 401 when signed
 * out; 429 when the per-user burst limit is reached.
 */
const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const refuse = (status: number, message: string) =>
  NextResponse.json({ error: { message } }, { status, headers: NO_STORE });

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string; certificateId: string }> },
) {
  const { slug, certificateId } = await params;
  const session = await readSession(request.cookies);
  // org:view - every member role; the database decides who may download.
  const access = await evaluateOrgAccess(session, slug, "org:view");
  switch (access.status) {
    case "ok":
      break;
    case "unauthenticated":
    case "stale-session":
      return refuse(401, "Please sign in.");
    case "suspended":
      return refuse(403, "This organization is suspended.");
    default:
      return refuse(404, "Not found.");
  }
  if (!idParam.safeParse(certificateId).success) return refuse(404, "Not found.");
  if (!certificateDownloadLimiter.take(access.user.id)) {
    return refuse(429, "Too many downloads. Please wait a few minutes and try again.");
  }

  try {
    const result = await downloadCertificate(
      { user: access.user, org: access.org, role: access.role },
      certificateId,
    );
    if (!result.ok) return refuse(404, "Not found.");
    const response = NextResponse.redirect(new URL(result.link.url, request.url), 302);
    for (const [k, v] of Object.entries(NO_STORE)) response.headers.set(k, v);
    return response;
  } catch (error) {
    if (error instanceof UnavailableError) return refuse(503, error.message);
    throw error;
  }
}
