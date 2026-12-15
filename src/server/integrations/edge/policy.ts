import "server-only";
import {
  EdgeUnavailableError,
  type DeliveryInput,
  type DeliverySeen,
  type EdgeErrorCode,
  type EdgeStore,
  type RateBucket,
} from "./store";

/**
 * The edge OUTAGE POLICY (Stage 13.4, design 9.4 and 11.3, decision R3), in one place.
 *
 * | Edge operation            | Edge unavailable (error, timeout, throttling, full fake)          |
 * | ------------------------- | ----------------------------------------------------------------- |
 * | webhook rate limit        | DENY: 503 + Retry-After (fail closed; senders retry)              |
 * | API write rate limit      | DENY: 503 + Retry-After (fail closed)                             |
 * | API read rate limit       | ALLOW, logged as degraded (API Gateway throttling still applies)  |
 * | duplicate fast path       | SKIP: continue to PostgreSQL (its unique key decides)             |
 * | mark accepted             | IGNORE: logged; the next duplicate is answered by PostgreSQL       |
 *
 * The policy only ever decides AFTER authentication and authorization: an edge outage can deny
 * or slow requests but never skip the signature, the integration/secret checks or PostgreSQL's
 * own checks. There is no in-memory fallback in production: "allow" for reads means "not
 * counted", and the shared limits of API Gateway and reserved concurrency still bound the load.
 */
export type RateKind = "webhook" | "api_read" | "api_write";

export const OUTAGE_POLICY = {
  webhook: "deny",
  api_write: "deny",
  api_read: "allow",
} as const satisfies Record<RateKind, "deny" | "allow">;

export const RATE_BUCKET_OF: Record<RateKind, RateBucket> = {
  webhook: "wh",
  api_read: "r",
  api_write: "w",
};

/** Proposal R5 (provisionally approved): per integration and minute; configurable. */
export const DEFAULT_RATE_LIMITS: Record<RateKind, number> = {
  webhook: 120,
  api_read: 300,
  api_write: 60,
};

/** Retry-After when the edge is unavailable. */
export const EDGE_OUTAGE_RETRY_AFTER_SECONDS = 30;

export type RateDecision =
  | { outcome: "allowed" }
  | { outcome: "limited"; retryAfterSeconds: number }
  /** Edge unavailable and the policy denies: answer 503. */
  | { outcome: "unavailable"; code: EdgeErrorCode; retryAfterSeconds: number }
  /** Edge unavailable and the policy allows (reads): not counted. */
  | { outcome: "allowed_degraded"; code: EdgeErrorCode };

const codeOf = (error: unknown): EdgeErrorCode =>
  error instanceof EdgeUnavailableError ? error.code : "unavailable";

/** Counts one request of `kind` for the integration and applies the outage policy. */
export async function checkRateLimit(
  edge: EdgeStore,
  input: { integrationId: string; kind: RateKind; limit: number; nowMs: number },
): Promise<RateDecision> {
  let hit;
  try {
    hit = await edge.hitRateLimit({
      integrationId: input.integrationId,
      bucket: RATE_BUCKET_OF[input.kind],
      limit: input.limit,
      nowMs: input.nowMs,
    });
  } catch (error) {
    if (error instanceof TypeError) throw error; // a programming error, never "allow"
    const code = codeOf(error);
    return OUTAGE_POLICY[input.kind] === "deny"
      ? { outcome: "unavailable", code, retryAfterSeconds: EDGE_OUTAGE_RETRY_AFTER_SECONDS }
      : { outcome: "allowed_degraded", code };
  }
  return hit.allowed
    ? { outcome: "allowed" }
    : { outcome: "limited", retryAfterSeconds: hit.retryAfterSeconds };
}

/** The duplicate fast path: `skipped` when the edge cannot answer (PostgreSQL decides). */
export async function lookUpDelivery(
  edge: EdgeStore,
  input: DeliveryInput,
): Promise<DeliverySeen | { state: "skipped"; code: EdgeErrorCode }> {
  try {
    return await edge.recordDelivery(input);
  } catch (error) {
    if (error instanceof TypeError) throw error;
    return { state: "skipped", code: codeOf(error) };
  }
}

/** Best effort after the PostgreSQL commit; returns the failure code instead of throwing. */
export async function markAcceptedBestEffort(
  edge: EdgeStore,
  input: DeliveryInput & { eventId: string },
): Promise<EdgeErrorCode | null> {
  try {
    await edge.markAccepted(input);
    return null;
  } catch (error) {
    if (error instanceof TypeError) throw error;
    return codeOf(error);
  }
}
