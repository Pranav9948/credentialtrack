import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Webhook signatures, scheme `generic_hmac_v1` (design Section 7.1).
 *
 *   X-CT-Timestamp:   Unix seconds
 *   X-CT-Delivery-Id: the sender's unique id for this delivery
 *   X-CT-Signature:   v1=<64 hex>[, v1=<64 hex> ...]   (several during the sender's own rotation)
 *
 * Signed bytes: "{timestamp}.{deliveryId}." followed by the raw body EXACTLY as received.
 * HMAC-SHA256 with the signing secret (the whole `whsec_...` string as UTF-8 key).
 * Comparisons are constant-time; any problem gives the same answer ("invalid").
 */
export const TIMESTAMP_HEADER = "x-ct-timestamp";
export const DELIVERY_ID_HEADER = "x-ct-delivery-id";
export const SIGNATURE_HEADER = "x-ct-signature";

/** Accepted clock difference between the sender and us, in seconds (both directions). */
export const TIMESTAMP_TOLERANCE_SECONDS = 300;
/** Same rule as the database (inbound_events_delivery_id_format). */
export const DELIVERY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;
const TIMESTAMP_PATTERN = /^[0-9]{1,12}$/;
const SIGNATURE_VALUE = /^v1=([0-9a-f]{64})$/;
/** At most this many signature values are looked at (bounds the work per request). */
export const MAX_SIGNATURES = 5;
const MAX_SIGNATURE_HEADER = 1024;

export interface HeaderReader {
  get(name: string): string | null;
}

export interface SignedHeaders {
  timestamp: number;
  deliveryId: string;
  /** Decoded HMAC values (32 bytes each). */
  signatures: Buffer[];
}

export type HeaderProblem =
  "missing_headers" | "bad_timestamp" | "bad_delivery_id" | "bad_signature" | "stale_timestamp";

/** Parses and checks the three headers and the time window. Never throws. */
export function readSignedHeaders(
  headers: HeaderReader,
  nowSeconds: number,
): { ok: true; value: SignedHeaders } | { ok: false; problem: HeaderProblem } {
  const timestamp = headers.get(TIMESTAMP_HEADER);
  const deliveryId = headers.get(DELIVERY_ID_HEADER);
  const signature = headers.get(SIGNATURE_HEADER);
  if (timestamp === null || deliveryId === null || signature === null) {
    return { ok: false, problem: "missing_headers" };
  }
  if (!TIMESTAMP_PATTERN.test(timestamp.trim())) return { ok: false, problem: "bad_timestamp" };
  const seconds = Number(timestamp.trim());
  if (Math.abs(nowSeconds - seconds) > TIMESTAMP_TOLERANCE_SECONDS) {
    return { ok: false, problem: "stale_timestamp" };
  }
  if (!DELIVERY_ID_PATTERN.test(deliveryId)) return { ok: false, problem: "bad_delivery_id" };
  if (signature.length > MAX_SIGNATURE_HEADER) return { ok: false, problem: "bad_signature" };
  const parts = signature
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > MAX_SIGNATURES) {
    return { ok: false, problem: "bad_signature" };
  }
  const signatures: Buffer[] = [];
  for (const part of parts) {
    const match = SIGNATURE_VALUE.exec(part);
    if (!match) return { ok: false, problem: "bad_signature" };
    signatures.push(Buffer.from(match[1], "hex"));
  }
  return { ok: true, value: { timestamp: seconds, deliveryId, signatures } };
}

/** The HMAC of one delivery with one secret. */
export function computeSignature(
  secret: string | Buffer,
  timestamp: number,
  deliveryId: string,
  rawBody: Uint8Array,
): Buffer {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${deliveryId}.`, "utf8")
    .update(rawBody)
    .digest();
}

/**
 * Which secret (if any) signed this delivery. Every secret is compared with every signature
 * value (no early exit on the secret loop), so timing does not reveal which one matched.
 */
export function matchSignature<T>(
  secrets: readonly { key: T; secret: Buffer }[],
  signed: SignedHeaders,
  rawBody: Uint8Array,
): T | null {
  let found: T | null = null;
  for (const { key, secret } of secrets) {
    const expected = computeSignature(secret, signed.timestamp, signed.deliveryId, rawBody);
    let ok = false;
    for (const candidate of signed.signatures) {
      // Lengths are always 32 (checked by the header parser); timingSafeEqual needs equal sizes.
      if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) ok = true;
    }
    if (ok && found === null) found = key;
  }
  return found;
}

/**
 * The headers a sender attaches (used by tests and by the integrator guide's example).
 * `secret` is the `whsec_...` string shown once in the admin page.
 */
export function signWebhook(
  secret: string,
  deliveryId: string,
  rawBody: Uint8Array | string,
  timestamp = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  const hex = computeSignature(secret, timestamp, deliveryId, body).toString("hex");
  return {
    "content-type": "application/json",
    [TIMESTAMP_HEADER]: String(timestamp),
    [DELIVERY_ID_HEADER]: deliveryId,
    [SIGNATURE_HEADER]: `v1=${hex}`,
  };
}
