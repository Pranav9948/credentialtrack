import "server-only";
import { createHash } from "node:crypto";

/**
 * Edge state (Stage 13.4, design Section 9): short-lived records at the edge of the system, kept
 * in DynamoDB in AWS and in memory locally. NEVER authoritative:
 *  - the delivery record is only a FAST PATH for duplicates; PostgreSQL's unique key on
 *    (integration_id, delivery_id) decides;
 *  - rate counters protect PostgreSQL from floods; they hold no business data.
 * Items hold an integration id, hashes, counters, epoch seconds and a PostgreSQL event uuid only:
 * no payloads, no personal data, no organization id, no raw delivery id.
 *
 * Tenant isolation: every key starts with the integration's uuid, which the caller resolved from
 * PostgreSQL AFTER the webhook signature (or API token) was verified. A request can therefore
 * only read or count records of the integration it authenticated as.
 */

/** Delivery records live 7 days (design 8.5): long enough for every sender's retry schedule. */
export const DELIVERY_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Fixed rate-limit windows of one minute; the counter item outlives its window by 2 minutes. */
export const RATE_WINDOW_SECONDS = 60;
export const RATE_ITEM_GRACE_SECONDS = 120;
/** Each edge call is bounded; a slow edge counts as unavailable (outage policy). */
export const EDGE_CALL_TIMEOUT_MS = 1_000;

/**
 * Separate counters per integration: webhooks, API reads, API writes. Stage 15.4 adds one per
 * Automation API route (health, job run, delivery claim, delivery result, workflow error), whose
 * subject is the automation client (automation/routes.ts), never an integration.
 */
export type RateBucket = "wh" | "r" | "w" | "ah" | "aj" | "ac" | "ar" | "ae";
export const RATE_BUCKETS: readonly RateBucket[] = ["wh", "r", "w", "ah", "aj", "ac", "ar", "ae"];
export const MAX_RATE_LIMIT = 100_000;

export type EdgeErrorCode =
  "unavailable" | "throttled" | "timeout" | "access_denied" | "misconfigured" | "capacity";

/** The edge store could not answer. Never carries AWS messages or key material. */
export class EdgeUnavailableError extends Error {
  constructor(readonly code: EdgeErrorCode) {
    super(`Edge store unavailable: ${code}`);
    this.name = "EdgeUnavailableError";
  }
}

export interface EdgeCallOptions {
  signal?: AbortSignal;
}

export interface RateHitInput {
  integrationId: string;
  bucket: RateBucket;
  /** Requests allowed per window (1 .. MAX_RATE_LIMIT). */
  limit: number;
  nowMs: number;
}

export interface RateHit {
  allowed: boolean;
  /** Seconds until the current window ends (>= 1); the Retry-After for a refusal. */
  retryAfterSeconds: number;
}

export interface DeliveryInput {
  integrationId: string;
  /** The sender's delivery id (only its SHA-256 is stored). */
  deliveryId: string;
  /** SHA-256 (hex) of the raw body. */
  bodySha256: string;
  nowMs: number;
}

/**
 * What the edge knows about a delivery:
 *  - new:      first sighting, now recorded as RECEIVED -> continue to PostgreSQL;
 *  - received: seen before but not (yet) committed      -> continue to PostgreSQL (never blocks);
 *  - accepted: committed in PostgreSQL as `eventId`     -> answer from the edge.
 */
export type DeliverySeen =
  | { state: "new" }
  | { state: "received" }
  | { state: "accepted"; eventId: string; sameBody: boolean };

export interface EdgeStore {
  readonly kind: "fake" | "dynamodb";
  /** Counts one request in the current window, atomically, unless the limit is reached. */
  hitRateLimit(input: RateHitInput, options?: EdgeCallOptions): Promise<RateHit>;
  /** Records the delivery as RECEIVED if it is absent (or expired), atomically. */
  recordDelivery(input: DeliveryInput, options?: EdgeCallOptions): Promise<DeliverySeen>;
  /** After the PostgreSQL commit: RECEIVED -> ACCEPTED with the event id (same body only). */
  markAccepted(
    input: DeliveryInput & { eventId: string },
    options?: EdgeCallOptions,
  ): Promise<void>;
}

// ------------------------------------------------------------------------ keys and checks

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Throws a TypeError for anything that must never reach a key (programming error). */
function requireUuid(value: string, what: string): void {
  if (!UUID.test(value)) throw new TypeError(`${what} must be a lower-case uuid`);
}

export const isEventId = (value: unknown): value is string =>
  typeof value === "string" && UUID.test(value);

export function checkDelivery(input: DeliveryInput): void {
  requireUuid(input.integrationId, "integrationId");
  if (typeof input.deliveryId !== "string" || input.deliveryId.length === 0) {
    throw new TypeError("deliveryId is required");
  }
  if (!SHA256_HEX.test(input.bodySha256)) throw new TypeError("bodySha256 must be hex SHA-256");
  checkNow(input.nowMs);
}

export function checkRateInput(input: RateHitInput): void {
  requireUuid(input.integrationId, "integrationId");
  if (!RATE_BUCKETS.includes(input.bucket)) throw new TypeError("unknown rate bucket");
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_RATE_LIMIT) {
    throw new TypeError("limit must be an integer between 1 and 100000");
  }
  checkNow(input.nowMs);
}

function checkNow(nowMs: number): void {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) throw new TypeError("nowMs must be epoch ms");
}

/** `DLV#<integration uuid>#<sha256(delivery id)>` - the raw delivery id is never stored. */
export function deliveryKey(integrationId: string, deliveryId: string): string {
  requireUuid(integrationId, "integrationId");
  return `DLV#${integrationId}#${createHash("sha256").update(deliveryId, "utf8").digest("hex")}`;
}

/** `RL#<integration uuid>#<bucket>#<minute number>` - a new window is a new item. */
export function rateKey(integrationId: string, bucket: RateBucket, minute: number): string {
  requireUuid(integrationId, "integrationId");
  if (!RATE_BUCKETS.includes(bucket)) throw new TypeError("unknown rate bucket");
  return `RL#${integrationId}#${bucket}#${minute}`;
}

/** The fixed window containing `nowMs`. */
export function rateWindow(nowMs: number) {
  const minute = Math.floor(nowMs / (RATE_WINDOW_SECONDS * 1000));
  const endMs = (minute + 1) * RATE_WINDOW_SECONDS * 1000;
  return {
    minute,
    /** TTL of the counter item (epoch seconds): window end + 2 minutes. */
    expiresAt: (minute + 1) * RATE_WINDOW_SECONDS + RATE_ITEM_GRACE_SECONDS,
    retryAfterSeconds: Math.max(1, Math.ceil((endMs - nowMs) / 1000)),
  };
}

export const epochSeconds = (nowMs: number) => Math.floor(nowMs / 1000);
