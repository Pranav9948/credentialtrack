/**
 * Shared checks for the Convex functions (Stage 8.8).
 *
 * - The SERVER SECRET (CONVEX_SYNC_SECRET, set on the Convex deployment and on our Next.js
 *   server only) authorizes WRITES: storing snapshots and registering viewer tokens. Missing or
 *   too short -> every call is refused (fail closed). Compared in constant time.
 * - VIEWER TOKENS are random values created by our Next.js server. Convex stores only their
 *   SHA-256 hash (they are 256-bit random, so a fast hash is enough). Option B: tokens never
 *   leave our server - the browser only receives updates the server streams to it.
 * Never log arguments here: they contain the secret / tokens.
 */

const MIN_SECRET_LENGTH = 32;
/** Viewer tokens: 32 random bytes, base64url (43 characters). */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const MAX_TOKEN_LIFETIME_MS = 15 * 60 * 1000;

/** Constant-time string comparison (no early exit on the first difference). */
export function constantTimeEqual(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export class NotAuthorizedError extends Error {
  constructor() {
    super("Not authorized");
    this.name = "NotAuthorizedError";
  }
}

/** Throws unless `secret` is our server's secret. */
export function requireServer(secret: string): void {
  const expected = process.env.CONVEX_SYNC_SECRET ?? "";
  if (expected.length < MIN_SECRET_LENGTH || !constantTimeEqual(secret, expected)) {
    throw new NotAuthorizedError();
  }
}

export function isWellFormedToken(token: string): boolean {
  return TOKEN_PATTERN.test(token);
}

export function isWellFormedHash(hash: string): boolean {
  return /^[0-9a-f]{64}$/.test(hash);
}

/** SHA-256 as lowercase hex (Web Crypto: available in the Convex runtime). */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
