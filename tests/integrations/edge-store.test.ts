import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDynamoEdgeStore } from "@/server/integrations/edge/dynamodb";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import {
  DELIVERY_TTL_SECONDS,
  EdgeUnavailableError,
  deliveryKey,
  rateKey,
  rateWindow,
  type EdgeStore,
} from "@/server/integrations/edge/store";
import { MockDynamo } from "./edge-dynamo-mock";

/**
 * Stage 13.4: the EdgeStore contract. The same tests run against the in-memory fake and the
 * DynamoDB adapter (on a mocked SDK client that applies DynamoDB's conditional-write rules
 * atomically, with random delays so concurrent requests interleave).
 */
const T0 = Date.UTC(2027, 0, 4, 10, 0, 0); // a minute boundary
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const A = sha("body A");
const B = sha("body B");

describe("edge keys and windows", () => {
  it("keys start with the integration uuid; the raw delivery id is never part of a key", () => {
    const integration = randomUUID();
    const key = deliveryKey(integration, "order-123:retry");
    expect(key).toBe(`DLV#${integration}#${sha("order-123:retry")}`);
    expect(key).not.toContain("order-123");
    expect(rateKey(integration, "wh", 28_934_160)).toBe(`RL#${integration}#wh#28934160`);
  });

  it("refuses anything that is not a lower-case uuid (no key injection)", () => {
    for (const bad of ["", "abc", `${randomUUID()}#x`, randomUUID().toUpperCase(), "RL#x"]) {
      expect(() => deliveryKey(bad, "d")).toThrow(TypeError);
      expect(() => rateKey(bad, "wh", 1)).toThrow(TypeError);
    }
    expect(() => rateKey(randomUUID(), "admin" as never, 1)).toThrow(TypeError);
  });

  it("fixed one-minute windows; TTL = window end + 2 minutes; Retry-After until the window ends", () => {
    expect(rateWindow(T0)).toEqual({
      minute: T0 / 60_000,
      expiresAt: T0 / 1000 + 60 + 120,
      retryAfterSeconds: 60,
    });
    expect(rateWindow(T0 + 59_500)).toMatchObject({ minute: T0 / 60_000, retryAfterSeconds: 1 });
    expect(rateWindow(T0 + 60_000).minute).toBe(T0 / 60_000 + 1);
  });
});

type Make = () => { store: EdgeStore; mock?: MockDynamo };
const makers: [string, Make][] = [
  ["in-memory fake", () => ({ store: new FakeEdgeStore() })],
  [
    "DynamoDB adapter (mocked SDK)",
    () => {
      const mock = new MockDynamo();
      mock.maxDelayMs = 3;
      return { store: createDynamoEdgeStore(mock.client, "ct-test-edge"), mock };
    },
  ],
];

describe.each(makers)("EdgeStore contract: %s", (_name, make) => {
  const integration = randomUUID();
  const hit = (store: EdgeStore, nowMs = T0, limit = 5, id = integration, bucket = "wh" as const) =>
    store.hitRateLimit({ integrationId: id, bucket, limit, nowMs });
  const delivery = (deliveryId: string, bodySha256 = A, nowMs = T0, id = integration) => ({
    integrationId: id,
    deliveryId,
    bodySha256,
    nowMs,
  });

  describe("rate limiting", () => {
    it("atomic under concurrency: exactly `limit` of many concurrent requests pass", async () => {
      const { store } = make();
      const results = await Promise.all(Array.from({ length: 60 }, () => hit(store, T0, 25)));
      expect(results.filter((r) => r.allowed)).toHaveLength(25);
      expect(results.filter((r) => !r.allowed)).toHaveLength(35);
      expect(results.every((r) => r.retryAfterSeconds === 60)).toBe(true);
    });

    it("a new window starts from zero; an old window is never read again", async () => {
      const { store } = make();
      for (let i = 0; i < 5; i++) expect((await hit(store, T0 + 1_000)).allowed).toBe(true);
      expect(await hit(store, T0 + 30_000)).toEqual({ allowed: false, retryAfterSeconds: 30 });
      expect((await hit(store, T0 + 60_000)).allowed).toBe(true);
    });

    it("separate counters per integration and per bucket (tenant isolation)", async () => {
      const { store } = make();
      const other = randomUUID();
      for (let i = 0; i < 2; i++) await hit(store, T0, 2);
      expect((await hit(store, T0, 2)).allowed).toBe(false);
      expect((await hit(store, T0, 2, other)).allowed).toBe(true);
      expect(
        (await store.hitRateLimit({ integrationId: integration, bucket: "r", limit: 2, nowMs: T0 }))
          .allowed,
      ).toBe(true);
    });

    it("refused requests are not counted (the counter stops at the limit)", async () => {
      const { store, mock } = make();
      for (let i = 0; i < 10; i++) await hit(store, T0, 3);
      if (mock) {
        const item = mock.items.get(rateKey(integration, "wh", T0 / 60_000))!;
        expect(item.hits.N).toBe("3");
        expect(item.expiresAt.N).toBe(String(T0 / 1000 + 180));
      } else {
        const item = (store as FakeEdgeStore).peek(rateKey(integration, "wh", T0 / 60_000));
        expect(item).toMatchObject({ hits: 3, expiresAt: T0 / 1000 + 180 });
      }
    });
  });

  describe("delivery records (duplicate fast path)", () => {
    it("new -> received -> accepted (same body) / accepted with another body", async () => {
      const { store } = make();
      expect(await store.recordDelivery(delivery("d1"))).toEqual({ state: "new" });
      expect(await store.recordDelivery(delivery("d1"))).toEqual({ state: "received" });
      const eventId = randomUUID();
      await store.markAccepted({ ...delivery("d1"), eventId });
      expect(await store.recordDelivery(delivery("d1"))).toEqual({
        state: "accepted",
        eventId,
        sameBody: true,
      });
      expect(await store.recordDelivery(delivery("d1", B))).toEqual({
        state: "accepted",
        eventId,
        sameBody: false,
      });
    });

    it("concurrent first sightings: exactly one is new", async () => {
      const { store } = make();
      const results = await Promise.all(
        Array.from({ length: 30 }, () => store.recordDelivery(delivery("race"))),
      );
      expect(results.filter((r) => r.state === "new")).toHaveLength(1);
      expect(results.filter((r) => r.state === "received")).toHaveLength(29);
    });

    it("markAccepted is idempotent and only accepts the recorded body", async () => {
      const { store } = make();
      await store.recordDelivery(delivery("d2"));
      const eventId = randomUUID();
      await store.markAccepted({ ...delivery("d2", B), eventId }); // another body: ignored
      expect(await store.recordDelivery(delivery("d2"))).toEqual({ state: "received" });
      await store.markAccepted({ ...delivery("d2"), eventId });
      await store.markAccepted({ ...delivery("d2"), eventId });
      expect(await store.recordDelivery(delivery("d2"))).toMatchObject({
        state: "accepted",
        eventId,
      });
      // An unknown delivery is not created by markAccepted.
      await store.markAccepted({ ...delivery("never-seen"), eventId });
      expect(await store.recordDelivery(delivery("never-seen"))).toEqual({ state: "new" });
    });

    it("expires after 7 days (checked in code, even if the item was not deleted yet)", async () => {
      const { store } = make();
      await store.recordDelivery(delivery("d3"));
      await store.markAccepted({ ...delivery("d3"), eventId: randomUUID() });
      const almost = T0 + DELIVERY_TTL_SECONDS * 1000;
      expect((await store.recordDelivery(delivery("d3", A, almost))).state).toBe("accepted");
      const later = almost + 1_000;
      expect(await store.recordDelivery(delivery("d3", A, later))).toEqual({ state: "new" });
    });

    it("delivery ids are per integration (tenant isolation)", async () => {
      const { store } = make();
      const other = randomUUID();
      await store.recordDelivery(delivery("shared-id"));
      await store.markAccepted({ ...delivery("shared-id"), eventId: randomUUID() });
      expect(await store.recordDelivery(delivery("shared-id", A, T0, other))).toEqual({
        state: "new",
      });
    });
  });

  it("invalid input is a programming error (TypeError), never sent to the store", async () => {
    const { store, mock } = make();
    await expect(store.recordDelivery(delivery("d", "not-a-hash"))).rejects.toThrow(TypeError);
    await expect(store.recordDelivery({ ...delivery("d"), integrationId: "x" })).rejects.toThrow(
      TypeError,
    );
    await expect(hit(store, T0, 0)).rejects.toThrow(TypeError);
    await expect(hit(store, T0, 100_001)).rejects.toThrow(TypeError);
    await expect(store.markAccepted({ ...delivery("d"), eventId: "not-a-uuid" })).rejects.toThrow(
      TypeError,
    );
    if (mock) expect(mock.calls).toHaveLength(0);
  });
});

describe("in-memory fake: production and memory bounds", () => {
  it("is refused in production", () => {
    expect(() => new FakeEdgeStore({ env: { NODE_ENV: "production" } })).toThrow(
      "not available in production",
    );
  });

  it("is bounded: expired items are removed first, then a full store answers like an outage", async () => {
    const store = new FakeEdgeStore({ maxItems: 3 });
    const id = randomUUID();
    for (const d of ["a", "b", "c"]) {
      await store.recordDelivery({ integrationId: id, deliveryId: d, bodySha256: A, nowMs: T0 });
    }
    const error = await store
      .recordDelivery({ integrationId: id, deliveryId: "d", bodySha256: A, nowMs: T0 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EdgeUnavailableError);
    expect((error as EdgeUnavailableError).code).toBe("capacity");
    await expect(
      store.hitRateLimit({ integrationId: id, bucket: "wh", limit: 5, nowMs: T0 }),
    ).rejects.toBeInstanceOf(EdgeUnavailableError);
    expect(store.size).toBe(3);
    // After the records expired, there is room again.
    const later = T0 + (DELIVERY_TTL_SECONDS + 1) * 1000;
    await store.recordDelivery({ integrationId: id, deliveryId: "d", bodySha256: A, nowMs: later });
    expect(store.size).toBe(1);
  });
});
