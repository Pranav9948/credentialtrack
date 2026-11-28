import type * as oidc from "openid-client";
import { getServerEnv } from "@/server/env";
import {
  SESSION_COOKIE,
  deleteChunkedCookie,
  readChunkedCookie,
  writeChunkedCookie,
  type CookieReader,
  type CookieWriter,
} from "./cookies";
import { deriveKey, nowSeconds, seal, unseal } from "./crypto";

/** Maximum session length: matches the Cognito refresh token lifetime (7 days). */
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/** Renew the access token when it has less than this many seconds left. */
const REFRESH_MARGIN_SECONDS = 60;

export interface SessionUser {
  /** Permanent Cognito user ID. */
  sub: string;
  email: string;
  name: string;
  /** users.id in our database (set at sign-in by the user sync). */
  dbUserId?: string;
}

export interface Session {
  user: SessionUser;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  expiresAt: number;
}

type TokenResponse = oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers;

const sessionKey = () => deriveKey(getServerEnv().SESSION_SECRET, "session");

/**
 * Builds our session from a Cognito token response.
 * On refresh, Cognito may not return a new refresh token or ID token, so previous values are kept.
 */
export function sessionFromTokens(tokens: TokenResponse, previous?: Session): Session {
  const claims = tokens.claims();
  const now = nowSeconds();

  const user: SessionUser | undefined = claims
    ? {
        ...previous?.user, // keeps dbUserId across token renewals
        sub: claims.sub,
        email: typeof claims.email === "string" ? claims.email : "",
        name: typeof claims.name === "string" ? claims.name : "",
      }
    : previous?.user;

  const refreshToken = tokens.refresh_token ?? previous?.refreshToken;

  if (!user || !refreshToken) throw new Error("Token response is missing user or refresh token");
  if (previous && previous.user.sub !== user.sub) throw new Error("Token subject changed");

  return {
    user,
    accessToken: tokens.access_token,
    refreshToken,
    accessTokenExpiresAt: now + (tokens.expiresIn() ?? 3600),
    expiresAt: previous?.expiresAt ?? now + SESSION_MAX_AGE_SECONDS,
  };
}

export function isExpired(session: Session): boolean {
  return session.expiresAt <= nowSeconds();
}

export function needsRefresh(session: Session): boolean {
  return session.accessTokenExpiresAt - REFRESH_MARGIN_SECONDS <= nowSeconds();
}

export async function sealSession(session: Session): Promise<string> {
  return seal({ ...session }, sessionKey(), session.expiresAt);
}

/** Reads and decrypts the session cookie. Returns null if missing, tampered or expired. */
export async function readSession(reader: CookieReader): Promise<Session | null> {
  const value = readChunkedCookie(reader, SESSION_COOKIE);
  if (!value) return null;

  const session = await unseal<Session>(value, sessionKey());
  if (!session || typeof session.user?.sub !== "string" || isExpired(session)) return null;
  return session;
}

export async function writeSession(writer: CookieWriter, reader: CookieReader, session: Session) {
  const value = await sealSession(session);
  const maxAge = Math.max(0, session.expiresAt - nowSeconds());
  writeChunkedCookie(writer, reader, SESSION_COOKIE, value, maxAge);
}

export function clearSession(writer: CookieWriter, reader: CookieReader) {
  deleteChunkedCookie(writer, reader, SESSION_COOKIE);
}
