import { NextResponse, type NextRequest } from "next/server";
import { refreshSession } from "@/server/auth/refresh";
import { clearSession, needsRefresh, readSession, writeSession } from "@/server/auth/session";
import { logger } from "@/server/log/logger";
import { REQUEST_ID_HEADER, requestIdFrom } from "@/server/log/request-id";

/**
 * The "door guard": runs before every protected page (see `config.matcher`).
 *
 * - No valid session  -> redirect to /auth/login?returnTo=<this page>
 * - Access token about to expire -> renew it silently with the refresh token
 * - Renewal refused (expired/revoked/disabled) -> clear cookie, redirect to sign in
 *
 * Pages ALSO check the session themselves (requireSession), so a mistake here can never
 * expose protected data on its own.
 */
export async function proxy(request: NextRequest) {
  // One request ID for this request: forwarded to the page / Server Action (request header)
  // and returned to the browser (response header) so support can match it to log lines.
  const requestId = requestIdFrom(request.headers);
  request.headers.set(REQUEST_ID_HEADER, requestId);

  const session = await readSession(request.cookies);
  if (!session) return withRequestId(redirectToLogin(request), requestId);

  if (!needsRefresh(session)) {
    return withRequestId(NextResponse.next({ request: { headers: request.headers } }), requestId);
  }

  const renewed = await refreshSession(session, logger.child({ requestId }));
  if (!renewed) return withRequestId(redirectToLogin(request), requestId);

  // Update the cookie for this request (so the page sees the new session) and for the browser.
  const requestWriter = {
    set: (name: string, value: string, options: { maxAge: number }) =>
      options.maxAge === 0 ? request.cookies.delete(name) : request.cookies.set(name, value),
  };
  // Snapshot of the cookies as the browser sent them, so stale chunks are removed on both sides.
  const before = request.cookies.getAll();
  const original = {
    get: (name: string) => before.find((c) => c.name === name),
    getAll: () => before,
  };
  await writeSession(requestWriter, original, renewed);
  const response = NextResponse.next({ request: { headers: request.headers } });
  await writeSession(response.cookies, original, renewed);
  return withRequestId(response, requestId);
}

function withRequestId(response: NextResponse, requestId: string): NextResponse {
  response.headers.set(REQUEST_ID_HEADER, requestId);
  return response;
}

function redirectToLogin(request: NextRequest) {
  const login = new URL("/auth/login", request.nextUrl.origin);
  login.searchParams.set("returnTo", request.nextUrl.pathname + request.nextUrl.search);

  const response = NextResponse.redirect(login, 307);
  clearSession(response.cookies, request.cookies);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export const config = {
  // Every protected area of the app. Add new protected sections here.
  // (Convenience redirect only: each page/action still checks access on the server.)
  matcher: ["/dashboard/:path*", "/profile/:path*", "/orgs/:path*", "/org/:path*", "/admin/:path*"],
};
