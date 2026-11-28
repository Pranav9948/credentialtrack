import { NextResponse, type NextRequest } from "next/server";
import * as oidc from "openid-client";
import { env } from "@/lib/env";
import { SCOPES, callbackUrl, getOidcConfig } from "@/server/auth/config";
import { writeFlow } from "@/server/auth/flow";
import { safeReturnTo } from "@/server/auth/return-to";
import { readSession } from "@/server/auth/session";
import { loggerFor, requestIdFrom } from "@/server/log/request";

/**
 * GET /auth/login?returnTo=/dashboard[&screen=signup]
 *
 * Creates state, nonce and a PKCE verifier, stores them in an encrypted short-lived cookie,
 * then redirects the browser to Cognito Managed Login (sign-in, or sign-up with screen=signup).
 */
export async function GET(request: NextRequest) {
  const log = loggerFor(requestIdFrom(request.headers), { route: "/auth/login" });
  const params = request.nextUrl.searchParams;
  const returnTo = safeReturnTo(params.get("returnTo"));

  // Already signed in with a complete session: skip Cognito.
  // Sessions from before user sync (no dbUserId) go through sign-in again, which fills it in
  // (Cognito usually remembers the user, so no password is needed).
  const existing = await readSession(request.cookies);
  if (existing?.user.dbUserId) {
    return noStore(NextResponse.redirect(new URL(returnTo, env.NEXT_PUBLIC_APP_URL), 303));
  }

  let config: oidc.Configuration;
  try {
    config = await getOidcConfig();
  } catch (error) {
    log.error({ err: error }, "Cognito configuration unavailable");
    return noStore(NextResponse.redirect(errorUrl("unavailable"), 303));
  }

  const codeVerifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();

  const authorizeUrl = oidc.buildAuthorizationUrl(config, {
    redirect_uri: callbackUrl(),
    scope: SCOPES,
    code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: "S256",
    state,
    nonce,
  });

  // Managed Login's /signup page accepts the same parameters as /oauth2/authorize.
  if (params.get("screen") === "signup") authorizeUrl.pathname = "/signup";

  const response = NextResponse.redirect(authorizeUrl, 303);
  await writeFlow(response.cookies, { state, nonce, codeVerifier, returnTo });
  return noStore(response);
}

function errorUrl(reason: string) {
  return new URL(`/auth/error?reason=${reason}`, env.NEXT_PUBLIC_APP_URL);
}

function noStore(response: NextResponse) {
  response.headers.set("Cache-Control", "no-store");
  return response;
}
