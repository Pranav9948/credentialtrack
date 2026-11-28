import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { clearSession, readSession } from "@/server/auth/session";
import { getServerEnv } from "@/server/env";
import { loggerFor, requestIdFrom } from "@/server/log/request";

/**
 * POST /auth/logout   (POST only, so another site cannot sign users out with a link or image)
 *
 * 1. Revokes the refresh token at Cognito, so a copied session cookie can never be renewed.
 * 2. Deletes our session cookie.
 * 3. Redirects to Cognito's /logout, which ends Cognito's own session and returns to our home page.
 */
export async function POST(request: NextRequest) {
  const log = loggerFor(requestIdFrom(request.headers), { route: "/auth/logout" });
  const appUrl = env.NEXT_PUBLIC_APP_URL;

  // Extra CSRF check: if the browser says where the form came from, it must be our site.
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(appUrl).origin) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  const { COGNITO_DOMAIN_URL, COGNITO_CLIENT_ID, COGNITO_CLIENT_SECRET } = getServerEnv();

  const session = await readSession(request.cookies);
  if (session) {
    try {
      const res = await fetch(`${COGNITO_DOMAIN_URL}/oauth2/revoke`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${btoa(`${COGNITO_CLIENT_ID}:${COGNITO_CLIENT_SECRET}`)}`,
        },
        body: new URLSearchParams({ token: session.refreshToken, client_id: COGNITO_CLIENT_ID }),
        signal: AbortSignal.timeout(5000),
        cache: "no-store",
      });
      if (!res.ok)
        log.warn({ status: res.status }, "Refresh token revocation returned an error status");
    } catch (error) {
      // Still sign the user out locally even if Cognito is unreachable.
      log.warn({ err: error }, "Refresh token revocation failed");
    }
  }

  const logoutUrl = new URL(`${COGNITO_DOMAIN_URL}/logout`);
  logoutUrl.searchParams.set("client_id", COGNITO_CLIENT_ID);
  logoutUrl.searchParams.set("logout_uri", appUrl);

  const response = NextResponse.redirect(logoutUrl, 303);
  clearSession(response.cookies, request.cookies);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
