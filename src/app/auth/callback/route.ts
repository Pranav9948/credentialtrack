import { NextResponse, type NextRequest } from "next/server";
import * as oidc from "openid-client";
import { env } from "@/lib/env";
import { getOidcConfig } from "@/server/auth/config";
import { clearFlow, readFlow } from "@/server/auth/flow";
import { oauthErrorCode } from "@/server/auth/refresh";
import { sessionFromTokens, writeSession } from "@/server/auth/session";
import { loggerFor, requestIdFrom } from "@/server/log/request";
import { syncUserFromCognito } from "@/server/users/sync";

/**
 * GET /auth/callback?code=...&state=...
 *
 * 1. Checks the encrypted sign-in flow cookie exists (else starts a fresh sign-in).
 * 2. Exchanges the code for tokens server-to-server (client secret + PKCE verifier) and
 *    verifies the ID token (signature, issuer, audience, expiry, nonce) and the state.
 * 3. Creates/updates the user's database row (Cognito sub; verified email only).
 * 4. Creates the encrypted HttpOnly session cookie and redirects to the original page.
 */
export async function GET(request: NextRequest) {
  const log = loggerFor(requestIdFrom(request.headers), { route: "/auth/callback" });
  const params = request.nextUrl.searchParams;
  const appUrl = env.NEXT_PUBLIC_APP_URL;

  // Cognito reported an error (e.g. the user cancelled).
  const cognitoError = params.get("error");
  if (cognitoError) {
    const reason = cognitoError === "access_denied" ? "cancelled" : "failed";
    return finish(NextResponse.redirect(new URL(`/auth/error?reason=${reason}`, appUrl), 303));
  }

  const flow = await readFlow(request.cookies);
  if (!flow) {
    // Flow cookie missing or expired (e.g. verification email took > 10 minutes):
    // start again; Cognito usually still remembers the user, so no password is needed.
    return finish(NextResponse.redirect(new URL("/auth/login", appUrl), 303));
  }

  try {
    const config = await getOidcConfig();
    // Build the URL from our configured app URL (not the Host header) so redirect_uri
    // always matches exactly what is registered in Cognito.
    const currentUrl = new URL(`/auth/callback${request.nextUrl.search}`, appUrl);

    const tokens = await oidc.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: flow.codeVerifier,
      expectedState: flow.state,
      expectedNonce: flow.nonce,
      idTokenExpected: true,
    });

    const session = sessionFromTokens(tokens);

    // Create/update our user row from the VERIFIED ID token (matched by sub only).
    const claims = tokens.claims();
    if (!claims) throw new Error("ID token missing");
    const { id } = await syncUserFromCognito(claims);
    session.user.dbUserId = id;

    const response = NextResponse.redirect(new URL(flow.returnTo, appUrl), 303);
    await writeSession(response.cookies, request.cookies, session);
    return finish(response);
  } catch (error) {
    log.error({ err: error, ...oauthErrorCode(error) }, "Sign-in callback failed");
    return finish(NextResponse.redirect(new URL("/auth/error?reason=failed", appUrl), 303));
  }
}

/** Always delete the one-time flow cookie and prevent caching. */
function finish(response: NextResponse) {
  clearFlow(response.cookies);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
