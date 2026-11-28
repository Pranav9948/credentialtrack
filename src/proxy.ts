import { NextResponse, type NextRequest } from "next/server";
import { refreshSession } from "@/server/auth/refresh";
import { clearSession, needsRefresh, readSession, writeSession } from "@/server/auth/session";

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
  const session = await readSession(request.cookies);
  if (!session) return redirectToLogin(request);

  if (!needsRefresh(session)) return NextResponse.next();

  const renewed = await refreshSession(session);
  if (!renewed) return redirectToLogin(request);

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
