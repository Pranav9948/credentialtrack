import * as oidc from "openid-client";
import type { Logger } from "pino";
import { logger as rootLogger } from "@/server/log/logger";
import { getOidcConfig } from "./config";
import { sessionFromTokens, type Session } from "./session";

/**
 * Silent renewal: swaps the refresh token for a new access token (and ID token).
 * Returns null if Cognito refuses (expired/revoked refresh token, disabled user) or is unreachable;
 * callers then treat the user as signed out.
 */
export async function refreshSession(
  session: Session,
  log: Logger = rootLogger,
): Promise<Session | null> {
  try {
    const config = await getOidcConfig();
    const tokens = await oidc.refreshTokenGrant(config, session.refreshToken);
    return sessionFromTokens(tokens, session);
  } catch (error) {
    log.warn({ err: error, ...oauthErrorCode(error) }, "Session refresh failed");
    return null;
  }
}

/** The OAuth error code (e.g. "invalid_grant") from an OAuth error - never the response body. */
export function oauthErrorCode(error: unknown): { oauthError?: string } {
  return error instanceof oidc.ResponseBodyError ? { oauthError: error.error } : {};
}
