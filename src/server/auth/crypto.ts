import { EncryptJWT, jwtDecrypt, type JWTPayload } from "jose";
import { hkdfSync } from "node:crypto";

/**
 * Encryption helpers for our cookies.
 *
 * - AES-256-GCM (JWE "dir" + "A256GCM"): contents are unreadable AND tamper-proof.
 * - A separate key is derived for each purpose (session cookie, sign-in flow cookie) from
 *   SESSION_SECRET, so one cookie type can never be swapped in for another.
 */
export type KeyPurpose = "session" | "auth-flow";

export function deriveKey(secret: string, purpose: KeyPurpose): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", secret, "credentialtrack", `cookie:${purpose}:v1`, 32));
}

export async function seal(
  payload: JWTPayload,
  key: Uint8Array,
  expiresAtSeconds: number,
): Promise<string> {
  return new EncryptJWT(payload)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuedAt()
    .setExpirationTime(expiresAtSeconds)
    .encrypt(key);
}

/** Returns the payload, or null if the value is tampered with, malformed or expired. */
export async function unseal<T>(value: string, key: Uint8Array): Promise<T | null> {
  try {
    const { payload } = await jwtDecrypt(value, key, {
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
    });
    return payload as T;
  } catch {
    return null;
  }
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
