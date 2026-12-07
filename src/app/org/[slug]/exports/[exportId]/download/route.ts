import { NextResponse, type NextRequest } from "next/server";
import type { DownloadNotice } from "@/lib/report-exports/download-notices";
import { readSession } from "@/server/auth/session";
import { evaluateOrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { UnavailableError } from "@/server/errors";
import { downloadExport, exportDownloadLimiter } from "@/server/exports/download";
import { idParam } from "@/server/training/common";

/**
 * GET /org/{slug}/exports/{exportId}/download   (design §17, §19; Stage 12.5, secured in 12.9)
 *
 * The browser's download link for an export the signed-in user REQUESTED. The session and the
 * organization membership are checked here (the role comes from the database, never from the
 * request); then downloadExport runs the shared rate limit, a fresh database authorization
 * (requester only), the storage check and a second authorization that records the issued link
 * (docs/stage-12.9-design.md §3). Success: 302 to a short-lived link (5 minutes, never past the
 * export's expiry), no-store, no-referrer.
 *
 * Refusals are friendly (D5): 303 back to the user's own exports list with a fixed notice code -
 * "unavailable" for EVERY inaccessible export (unknown, another organization's, someone else's,
 * expired, not ready, file missing - D9), "limited" (rate limit) or "busy" (storage or database
 * temporarily unavailable). Signed out: 401; suspended organization: 403; not a member or no such
 * organization: 404 (the organization's lists are not reachable either).
 */
const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const refuse = (status: number, message: string) =>
  NextResponse.json({ error: { message } }, { status, headers: NO_STORE });

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string; exportId: string }> },
) {
  const { slug, exportId } = await params;
  const session = await readSession(request.cookies);
  // org:view - every member role; the database decides who may download this export.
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

  // Back to the list this user's exports are shown on (staff: My exports; learners: My report).
  // A role with neither list (assessors never have exports) gets a plain 404.
  const back = (notice: DownloadNotice) => {
    const s = access.org.slug;
    const target = hasPermission(access.role, "reports:view")
      ? `/org/${s}/reports/exports?download=${notice}`
      : hasPermission(access.role, "records:view-own")
        ? `/org/${s}/my-report?download=${notice}#evidence-packs`
        : null;
    if (!target) return refuse(404, "Not found.");
    const response = NextResponse.redirect(new URL(target, request.url), 303);
    for (const [k, v] of Object.entries(NO_STORE)) response.headers.set(k, v);
    return response;
  };

  if (!idParam.safeParse(exportId).success) return back("unavailable");
  if (!exportDownloadLimiter.take(access.user.id)) return back("limited");

  let result: Awaited<ReturnType<typeof downloadExport>>;
  try {
    result = await downloadExport(
      { user: access.user, org: access.org, role: access.role },
      exportId,
    );
  } catch (error) {
    if (error instanceof UnavailableError) return back("busy");
    throw error;
  }
  if (!result.ok) {
    return back(
      result.refusal === "rate_limited"
        ? "limited"
        : result.refusal === "unavailable"
          ? "busy"
          : "unavailable",
    );
  }
  const response = NextResponse.redirect(new URL(result.link.url, request.url), 302);
  for (const [k, v] of Object.entries(NO_STORE)) response.headers.set(k, v);
  return response;
}
