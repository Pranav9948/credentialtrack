import * as oidc from "openid-client";
import { getOidcConfig } from "./config";
import { sessionFromTokens, type Session } from "./session";

/**
 * Silent renewal: swaps the refresh token for a new access token (and ID token).
 * Returns null if Cognito refuses (expired/revoked refresh token, disabled user) or is unreachable;
 * callers then treat the user as signed out.
 */
export async function refreshSession(session: Session): Promise<Session | null> {
  try {
    const config = await getOidcConfig();
    const tokens = await oidc.refreshTokenGrant(config, session.refreshToken);
    return sessionFromTokens(tokens, session);
  } catch (error) {
    console.warn("Session refresh failed:", errorName(error));
    return null;
  }
}

/** Logs only the error type/code, never tokens or response bodies. */
export function errorName(error: unknown): string {
  if (error instanceof oidc.ResponseBodyError) return `${error.name}: ${error.error}`;
  if (error instanceof Error) return `${error.name}: ${error.message.slice(0, 120)}`;
  return "UnknownError";
}
