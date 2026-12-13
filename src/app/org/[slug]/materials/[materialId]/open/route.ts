import { NextResponse, type NextRequest } from "next/server";
import { readSession } from "@/server/auth/session";
import { evaluateOrgAccess } from "@/server/authz/org-access";
import { UnavailableError } from "@/server/errors";
import { idParam } from "@/server/training/common";
import { openMaterial } from "@/server/training/material-access";

/**
 * GET /org/{slug}/materials/{materialId}/open   (Stage 9.5)
 *
 * Opens a learning material: checks the session, the organization membership and - in the
 * database, every time - whether this person may open this material now (staff: available or
 * archived; learners: app.learner_can_view_material). Only then it redirects to a 5-minute
 * download link (local signed token or CloudFront signed URL). The storage key never appears.
 *
 * Refusals are deliberately alike: 404 for "no such organization / not a member / no such
 * material / another organization's material / not open to you"; 401 when signed out.
 *
 * ?mode=watch (MP4 videos only): the same checks, then a 2-hour link the browser may play in the
 * page (used by the video player's src). Anything else is a normal download.
 */
const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const refuse = (status: number, message: string) =>
  NextResponse.json({ error: { message } }, { status, headers: NO_STORE });

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string; materialId: string }> },
) {
  const { slug, materialId } = await params;
  const session = await readSession(request.cookies);
  // org:view - every member role (learners included); the material check decides the rest.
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
  if (!idParam.safeParse(materialId).success) return refuse(404, "Not found.");

  try {
    const mode = request.nextUrl.searchParams.get("mode") === "watch" ? "watch" : "download";
    const result = await openMaterial(
      { user: access.user, org: access.org, role: access.role },
      materialId,
      undefined,
      { mode },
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
