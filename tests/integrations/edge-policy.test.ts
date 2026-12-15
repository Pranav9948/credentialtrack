import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveEdge } from "@/server/integrations/edge/config";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import {
  DEFAULT_RATE_LIMITS,
  OUTAGE_POLICY,
  checkRateLimit,
  lookUpDelivery,
  markAcceptedBestEffort,
} from "@/server/integrations/edge/policy";
import { MockDynamo } from "./edge-dynamo-mock";

/** Stage 13.4: the explicit outage policy and the edge configuration rules. */
const T0 = Date.UTC(2027, 0, 4, 10, 0, 0);
const BODY = "a".repeat(64);

describe("outage policy", () => {
  it("is exactly: webhooks and API writes fail closed, API reads are allowed (R3)", () => {
    expect(OUTAGE_POLICY).toEqual({ webhook: "deny", api_write: "deny", api_read: "allow" });
    expect(DEFAULT_RATE_LIMITS).toEqual({ webhook: 120, api_read: 300, api_write: 60 });
  });

  it.each([
    ["webhook", { outcome: "unavailable", code: "timeout", retryAfterSeconds: 30 }],
    ["api_write", { outcome: "unavailable", code: "timeout", retryAfterSeconds: 30 }],
    ["api_read", { outcome: "allowed_degraded", code: "timeout" }],
  ] as const)("edge down: %s -> %o", async (kind, expected) => {
    const edge = new FakeEdgeStore();
    edge.fail.hitRateLimit = "timeout";
    expect(
      await checkRateLimit(edge, { integrationId: randomUUID(), kind, limit: 5, nowMs: T0 }),
    ).toEqual(expected);
  });

  it("an unexpected error from a store also fails closed for writes", async () => {
    const edge = new FakeEdgeStore();
    edge.hitRateLimit = async () => {
      throw new Error("boom");
    };
    expect(
      await checkRateLimit(edge, {
        integrationId: randomUUID(),
        kind: "webhook",
        limit: 5,
        nowMs: T0,
      }),
    ).toMatchObject({ outcome: "unavailable", code: "unavailable" });
  });

  it("limited / allowed, with each kind in its own bucket", async () => {
    const edge = new FakeEdgeStore();
    const integrationId = randomUUID();
    const check = (kind: "webhook" | "api_read" | "api_write") =>
      checkRateLimit(edge, { integrationId, kind, limit: 1, nowMs: T0 + 15_000 });
    expect(await check("webhook")).toEqual({ outcome: "allowed" });
    expect(await check("webhook")).toEqual({ outcome: "limited", retryAfterSeconds: 45 });
    expect(await check("api_read")).toEqual({ outcome: "allowed" });
    expect(await check("api_write")).toEqual({ outcome: "allowed" });
  });

  it("duplicate fast path is skipped and mark-accepted ignored when the edge is down", async () => {
    const edge = new FakeEdgeStore();
    edge.fail.recordDelivery = "throttled";
    edge.fail.markAccepted = "unavailable";
    const input = { integrationId: randomUUID(), deliveryId: "d", bodySha256: BODY, nowMs: T0 };
    expect(await lookUpDelivery(edge, input)).toEqual({ state: "skipped", code: "throttled" });
    expect(await markAcceptedBestEffort(edge, { ...input, eventId: randomUUID() })).toBe(
      "unavailable",
    );
  });

  it("programming errors are never turned into allow/skip", async () => {
    const edge = new FakeEdgeStore();
    await expect(
      checkRateLimit(edge, { integrationId: "bad", kind: "api_read", limit: 5, nowMs: T0 }),
    ).rejects.toThrow(TypeError);
    await expect(
      lookUpDelivery(edge, { integrationId: "bad", deliveryId: "d", bodySha256: BODY, nowMs: T0 }),
    ).rejects.toThrow(TypeError);
  });
});

describe("edge configuration", () => {
  it("development: the in-memory fake by default, with the default limits", () => {
    const r = resolveEdge({ NODE_ENV: "development" });
    expect(r.status).toBe("ready");
    if (r.status === "ready") {
      expect(r.settings.edge.kind).toBe("fake");
      expect(r.settings.limits).toEqual(DEFAULT_RATE_LIMITS);
    }
  });

  it("production: the fake is refused, and an unset driver is misconfigured (no silent fallback)", () => {
    expect(resolveEdge({ NODE_ENV: "production", INTEGRATIONS_EDGE_DRIVER: "fake" })).toEqual({
      status: "misconfigured",
      problems: ["INTEGRATIONS_EDGE_DRIVER=fake is not allowed in production"],
    });
    expect(resolveEdge({ NODE_ENV: "production" })).toEqual({
      status: "misconfigured",
      problems: ["INTEGRATIONS_EDGE_DRIVER must be dynamodb in production"],
    });
  });

  it("dynamodb: needs a table and a region; never falls back to the fake", () => {
    const bad = resolveEdge({
      NODE_ENV: "production",
      INTEGRATIONS_EDGE_DRIVER: "dynamodb",
      INTEGRATIONS_EDGE_TABLE: "x",
      INTEGRATIONS_AWS_REGION: "mars",
    });
    expect(bad).toEqual({
      status: "misconfigured",
      problems: [
        "INTEGRATIONS_EDGE_TABLE must be a DynamoDB table name",
        "INTEGRATIONS_AWS_REGION must be an AWS region such as ap-southeast-2",
      ],
    });
    const mock = new MockDynamo();
    const ok = resolveEdge(
      {
        NODE_ENV: "production",
        INTEGRATIONS_EDGE_DRIVER: "dynamodb",
        INTEGRATIONS_EDGE_TABLE: "credentialtrack-prod-integration-edge",
        INTEGRATIONS_AWS_REGION: "ap-southeast-2",
        INTEGRATIONS_RATE_LIMIT_WEBHOOK: "200",
      },
      { dynamoSend: mock.client },
    );
    expect(ok.status).toBe("ready");
    if (ok.status === "ready") {
      expect(ok.settings.edge.kind).toBe("dynamodb");
      expect(ok.settings.limits.webhook).toBe(200);
    }
  });

  it("limits: whole numbers 1..100000; problems name the variable, never the value", () => {
    const r = resolveEdge({
      NODE_ENV: "development",
      INTEGRATIONS_RATE_LIMIT_API_READ: "0",
      INTEGRATIONS_RATE_LIMIT_API_WRITE: "secret-ish-1.5",
    });
    expect(r).toEqual({
      status: "misconfigured",
      problems: [
        "INTEGRATIONS_RATE_LIMIT_API_READ must be a whole number between 1 and 100000",
        "INTEGRATIONS_RATE_LIMIT_API_WRITE must be a whole number between 1 and 100000",
      ],
    });
    expect(JSON.stringify(r)).not.toContain("secret-ish");
    expect(resolveEdge({ INTEGRATIONS_EDGE_DRIVER: "redis" })).toMatchObject({
      status: "misconfigured",
    });
  });
});
