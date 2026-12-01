import "server-only";
import type { ConvexCaller } from "./convex";

/**
 * Viewer tokens (Stage 8.9, Option B). Created by our server for ONE stream after the staff
 * permission check; only the SHA-256 HASH is registered in Convex. The token itself lives only in
 * that stream's memory and is sent only from our server to Convex - never to a browser, never
 * logged.
 */
export const TOKEN_LIFETIME_MS = 15 * 60 * 1000;

export interface ViewerToken {
  token: string;
  hash: string;
}

/** 32 random bytes, base64url (43 characters), and its SHA-256 hex (Web Crypto). */
export async function createViewerToken(): Promise<ViewerToken> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = Buffer.from(bytes).toString("base64url");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hash = Buffer.from(digest).toString("hex");
  return { token, hash };
}

export interface TokenRegistry {
  issue(hash: string, orgId: string, cohortId: string, expiresAt: number): Promise<void>;
  revoke(hash: string): Promise<void>;
}

/** Registers / revokes token hashes in Convex with the server secret. */
export function convexTokenRegistry(caller: ConvexCaller, secret: string): TokenRegistry {
  return {
    issue: async (hash, orgId, cohortId, expiresAt) => {
      await caller.mutation("tokens:issueViewerToken", {
        secret,
        tokenHash: hash,
        orgId,
        cohortId,
        expiresAt,
      });
    },
    revoke: async (hash) => {
      await caller.mutation("tokens:revokeViewerToken", { secret, tokenHash: hash });
    },
  };
}
