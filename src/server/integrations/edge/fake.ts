import "server-only";
import {
  DELIVERY_TTL_SECONDS,
  EdgeUnavailableError,
  checkDelivery,
  checkRateInput,
  deliveryKey,
  epochSeconds,
  isEventId,
  rateKey,
  rateWindow,
  type DeliveryInput,
  type DeliverySeen,
  type EdgeErrorCode,
  type EdgeStore,
  type RateHit,
  type RateHitInput,
} from "./store";

/**
 * In-memory EdgeStore for local development and tests (Stage 13.4). Same rules as the DynamoDB
 * adapter: conditional create of delivery records, atomic counters, expiry checked in code.
 *
 * - Refused in production (the constructor throws): production uses DynamoDB or fails closed.
 * - Bounded: at most `maxItems` items. Expired items are removed first; if the store is still
 *   full it answers like an outage (EdgeUnavailableError "capacity"), so the outage policy
 *   applies - memory never grows without limit.
 * - Atomic: every operation checks and changes the map without an `await` in between, so
 *   concurrent requests in one process are serialized by the event loop. It is per process:
 *   not shared between server instances (that is DynamoDB's job).
 */
type Env = Record<string, string | undefined>;

interface DeliveryItem {
  status: "RECEIVED" | "ACCEPTED";
  bodySha256: string;
  eventId?: string;
  firstSeenAt: number;
  expiresAt: number;
}
interface RateItem {
  hits: number;
  expiresAt: number;
}

export const FAKE_EDGE_MAX_ITEMS = 10_000;

export class FakeEdgeStore implements EdgeStore {
  readonly kind = "fake" as const;
  private readonly items = new Map<string, DeliveryItem | RateItem>();
  private readonly maxItems: number;
  /** Tests: make a method fail (until cleared) like an outage. */
  fail: Partial<Record<"hitRateLimit" | "recordDelivery" | "markAccepted", EdgeErrorCode>> = {};

  constructor(options: { maxItems?: number; env?: Env } = {}) {
    if ((options.env ?? process.env).NODE_ENV === "production") {
      throw new Error("The in-memory edge store is not available in production");
    }
    this.maxItems = options.maxItems ?? FAKE_EDGE_MAX_ITEMS;
  }

  async hitRateLimit(input: RateHitInput): Promise<RateHit> {
    checkRateInput(input);
    this.check("hitRateLimit");
    const window = rateWindow(input.nowMs);
    const key = rateKey(input.integrationId, input.bucket, window.minute);
    const now = epochSeconds(input.nowMs);
    let item = this.items.get(key) as RateItem | undefined;
    if (item && item.expiresAt < now) {
      this.items.delete(key);
      item = undefined;
    }
    if (item && item.hits >= input.limit) {
      return { allowed: false, retryAfterSeconds: window.retryAfterSeconds };
    }
    if (!item) {
      this.makeRoom(now);
      this.items.set(key, { hits: 1, expiresAt: window.expiresAt });
    } else {
      item.hits += 1;
    }
    return { allowed: true, retryAfterSeconds: window.retryAfterSeconds };
  }

  async recordDelivery(input: DeliveryInput): Promise<DeliverySeen> {
    checkDelivery(input);
    this.check("recordDelivery");
    const key = deliveryKey(input.integrationId, input.deliveryId);
    const now = epochSeconds(input.nowMs);
    const existing = this.items.get(key) as DeliveryItem | undefined;
    if (!existing || existing.expiresAt < now) {
      if (!existing) this.makeRoom(now);
      this.items.set(key, {
        status: "RECEIVED",
        bodySha256: input.bodySha256,
        firstSeenAt: now,
        expiresAt: now + DELIVERY_TTL_SECONDS,
      });
      return { state: "new" };
    }
    if (existing.status === "ACCEPTED" && existing.eventId) {
      return {
        state: "accepted",
        eventId: existing.eventId,
        sameBody: existing.bodySha256 === input.bodySha256,
      };
    }
    return { state: "received" };
  }

  async markAccepted(input: DeliveryInput & { eventId: string }): Promise<void> {
    checkDelivery(input);
    if (!isEventId(input.eventId)) throw new TypeError("eventId must be a uuid");
    this.check("markAccepted");
    const item = this.items.get(deliveryKey(input.integrationId, input.deliveryId)) as
      DeliveryItem | undefined;
    // Same condition as DynamoDB: the item exists and has the same body hash.
    if (!item || item.bodySha256 !== input.bodySha256) return;
    item.status = "ACCEPTED";
    item.eventId = input.eventId;
  }

  /** Tests: number of items held. */
  get size(): number {
    return this.items.size;
  }

  /** Tests: a copy of an item (by its key). */
  peek(key: string): Readonly<DeliveryItem | RateItem> | undefined {
    const item = this.items.get(key);
    return item ? { ...item } : undefined;
  }

  private check(method: keyof FakeEdgeStore["fail"]): void {
    const code = this.fail[method];
    if (code) throw new EdgeUnavailableError(code);
  }

  private makeRoom(now: number): void {
    if (this.items.size < this.maxItems) return;
    for (const [key, item] of this.items) if (item.expiresAt < now) this.items.delete(key);
    if (this.items.size >= this.maxItems) throw new EdgeUnavailableError("capacity");
  }
}
