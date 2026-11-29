import "server-only";
import type { NextRequest } from "next/server";
import type { Logger } from "pino";
import { SESSION_COOKIE, readChunkedCookie } from "@/server/auth/cookies";
import { refreshSession } from "@/server/auth/refresh";
import { needsRefresh, readSession, type Session } from "@/server/auth/session";

/**
 * Session handling for API routes (Step 6.2).
 *
 * The proxy (src/proxy.ts) does not run for /api, and an API must answer with JSON - never a
 * redirect to the sign-in page. So API routes read and renew the session here, using the same
 * Stage 4 helpers as the proxy (readSession / needsRefresh / refreshSession).
 *
 * The result tells the API wrapper what to do with the cookie on EVERY response path:
 * - `renewed`     -> write the renewed session cookie (success and error responses alike)
 * - `clearCookie` -> delete the session cookie (renewal refused, or tampered/expired cookie)
 */
export type ApiSessionResult =
  | { status: "ok"; session: Session & { user: { dbUserId: string } }; renewed: Session | null }
  | { status: "signed-out"; clearCookie: boolean; renewed: null }
  // Valid session from before user sync (no database user id): sign in again fills it in.
  | { status: "stale-session"; renewed: Session | null };

export async function resolveApiSession(
  request: NextRequest,
  log: Logger,
): Promise<ApiSessionResult> {
  const session = await readSession(request.cookies);
  if (!session) {
    // A cookie that is present but unreadable (tampered, expired, old key) is deleted.
    const hadCookie = readChunkedCookie(request.cookies, SESSION_COOKIE) !== undefined;
    return { status: "signed-out", clearCookie: hadCookie, renewed: null };
  }

  let current = session;
  let renewed: Session | null = null;
  if (needsRefresh(session)) {
    renewed = await refreshSession(session, log);
    // Cognito refused (expired/revoked refresh token, disabled user) or is unreachable.
    if (!renewed) return { status: "signed-out", clearCookie: true, renewed: null };
    current = renewed;
  }

  const dbUserId = current.user.dbUserId;
  if (!dbUserId) return { status: "stale-session", renewed };
  return {
    status: "ok",
    session: { ...current, user: { ...current.user, dbUserId } },
    renewed,
  };
}
