import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { nowSeconds } from "./crypto";
import { readSession, writeSession, type Session, type SessionUser } from "./session";

/**
 * Session helpers for Server Components and Server Actions (the "second lock").
 * Only the user's display details leave the server; tokens stay in the encrypted cookie.
 */

/** The current session, or null. Cached per request. */
export const getSession = cache(async (): Promise<Session | null> => {
  return readSession(await cookies());
});

/** The signed-in user's display details, or null. Safe to pass to UI. */
export async function getCurrentUser(): Promise<SessionUser | null> {
  return (await getSession())?.user ?? null;
}

/**
 * Use at the top of every protected page and server action.
 * Redirects to sign-in if there is no valid session or the access token has expired
 * (the proxy normally renews it before we get here).
 */
export async function requireSession(returnTo: string): Promise<Session> {
  const session = await getSession();
  if (!session || session.accessTokenExpiresAt <= nowSeconds()) {
    redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  }
  return session;
}

/**
 * Like requireSession, but also requires the database user id (set by the sign-in user
 * sync). Sessions from before user sync go through sign-in again, which fills it in.
 */
export async function requireUserSession(
  returnTo: string,
): Promise<Session & { user: SessionUser & { dbUserId: string } }> {
  const session = await requireSession(returnTo);
  const dbUserId = session.user.dbUserId;
  if (!dbUserId) redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  return { ...session, user: { ...session.user, dbUserId } };
}

/** Saves an updated session (e.g. after a profile change). Server Actions / route handlers only. */
export async function saveSession(session: Session): Promise<void> {
  const store = await cookies();
  await writeSession(store, store, session);
}
