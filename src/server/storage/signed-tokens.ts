import "server-only";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import { STORAGE_KEY_PATTERN } from "./keys";

/**
 * Short-lived signed tokens for the LOCAL storage driver (Stage 9.3): the "link" a browser gets
 * for one upload or one download.
 *
 *   v1.<payload>.<signature>
 *   payload    AES-256-GCM encrypted claims (so the storage key inside is never visible)
 *   signature  HMAC-SHA256 over "v1.<payload>", checked FIRST, in constant time
 *
 * Both keys are derived (HKDF) from FILE_STORAGE_SIGNING_SECRET, which stays on the server.
 * Checks, in order: format and length -> signature -> decryption -> claims -> purpose -> expiry.
 */

const VERSION = "v1";
const MAX_TOKEN_LENGTH = 4096;

const key = z.string().regex(STORAGE_KEY_PATTERN);
const downloadClaims = z
  .object({
    purpose: z.literal("download"),
    key,
    fileName: z.string().min(1).max(255),
    contentType: z.string().min(1).max(200),
    disposition: z.enum(["attachment", "inline"]),
    exp: z.number().int().positive(),
    /** Stage 12.10: the area of the file; absent = "files" (links issued before). */
    area: z.enum(["files", "exports"]).optional(),
  })
  .strict();
const uploadClaims = z
  .object({
    purpose: z.literal("upload"),
    key,
    contentType: z.string().min(1).max(200),
    sizeBytes: z.number().int().positive(),
    exp: z.number().int().positive(),
  })
  .strict();

export type DownloadClaims = z.infer<typeof downloadClaims>;
export type UploadClaims = z.infer<typeof uploadClaims>;
type Claims = DownloadClaims | UploadClaims;

export type TokenProblem = "malformed" | "bad-signature" | "wrong-purpose" | "expired";
export type TokenResult<C> = { ok: true; claims: C } | { ok: false; problem: TokenProblem };

const b64 = (b: Buffer) => b.toString("base64url");

export function createTokenCodec(secret: string) {
  if (secret.length < 32) throw new Error("The signing secret must be at least 32 characters");
  const derive = (info: string) =>
    Buffer.from(hkdfSync("sha256", secret, "credentialtrack-file-links", info, 32));
  const encKey = derive("enc");
  const macKey = derive("mac");
  const mac = (data: string) => createHmac("sha256", macKey).update(data).digest();

  function seal(claims: Claims): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encKey, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(claims), "utf8"), cipher.final()]);
    const payload = b64(Buffer.concat([iv, body, cipher.getAuthTag()]));
    return `${VERSION}.${payload}.${b64(mac(`${VERSION}.${payload}`))}`;
  }

  function open<P extends Claims["purpose"]>(
    token: string,
    purpose: P,
    nowSeconds: number,
  ): TokenResult<Extract<Claims, { purpose: P }>> {
    if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) {
      return { ok: false, problem: "malformed" };
    }
    const parts = token.split(".");
    if (
      parts.length !== 3 ||
      parts[0] !== VERSION ||
      !/^[A-Za-z0-9_-]+$/.test(parts[1] + parts[2])
    ) {
      return { ok: false, problem: "malformed" };
    }
    const given = Buffer.from(parts[2], "base64url");
    const expected = mac(`${VERSION}.${parts[1]}`);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return { ok: false, problem: "bad-signature" };
    }
    let claims: unknown;
    try {
      const raw = Buffer.from(parts[1], "base64url");
      if (raw.length < 12 + 16 + 1) return { ok: false, problem: "malformed" };
      const decipher = createDecipheriv("aes-256-gcm", encKey, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const json = Buffer.concat([
        decipher.update(raw.subarray(12, raw.length - 16)),
        decipher.final(),
      ]);
      claims = JSON.parse(json.toString("utf8"));
    } catch {
      return { ok: false, problem: "malformed" };
    }
    const parsed = (purpose === "download" ? downloadClaims : uploadClaims).safeParse(claims);
    if (!parsed.success) {
      const other = (purpose === "download" ? uploadClaims : downloadClaims).safeParse(claims);
      return { ok: false, problem: other.success ? "wrong-purpose" : "malformed" };
    }
    if (parsed.data.exp <= nowSeconds) return { ok: false, problem: "expired" };
    return { ok: true, claims: parsed.data as Extract<Claims, { purpose: P }> };
  }

  return { seal, open };
}

export type TokenCodec = ReturnType<typeof createTokenCodec>;
