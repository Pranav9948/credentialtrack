import { createHash, randomUUID } from "node:crypto";
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import { describe, expect, it } from "vitest";
import {
  EXPRESSIONS,
  createDynamoClient,
  createDynamoEdgeStore,
  edgeErrorCode,
} from "@/server/integrations/edge/dynamodb";
import { EdgeUnavailableError } from "@/server/integrations/edge/store";
import { MockDynamo, awsError } from "./edge-dynamo-mock";

/**
 * Stage 13.4: the DynamoDB adapter's exact requests (key design, conditions, TTL) and its failure
 * mapping, against a mocked SDK client. No AWS call is made.
 */
const T0 = Date.UTC(2027, 0, 4, 10, 0, 30);
const NOW = T0 / 1000;
const MINUTE = Math.floor(T0 / 60_000);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BODY = sha("body");
const TABLE = "credentialtrack-test-integration-edge";

function setUp() {
  const mock = new MockDynamo();
  return { mock, store: createDynamoEdgeStore(mock.client, TABLE, { timeoutMs: 50 }) };
}

describe("DynamoDB edge adapter: requests", () => {
  const integration = randomUUID();

  it("rate limit: one conditional UpdateItem on RL#<integration>#<bucket>#<minute>", async () => {
    const { mock, store } = setUp();
    await store.hitRateLimit({ integrationId: integration, bucket: "w", limit: 60, nowMs: T0 });
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0].name).toBe(UpdateItemCommand.name);
    expect(mock.calls[0].input).toEqual({
      TableName: TABLE,
      Key: { pk: { S: `RL#${integration}#w#${MINUTE}` } },
      UpdateExpression: "ADD #hits :one SET #exp = if_not_exists(#exp, :exp)",
      ConditionExpression: "attribute_not_exists(#hits) OR #hits < :limit",
      ExpressionAttributeNames: { "#hits": "hits", "#exp": "expiresAt" },
      ExpressionAttributeValues: {
        ":one": { N: "1" },
        ":exp": { N: String((MINUTE + 1) * 60 + 120) },
        ":limit": { N: "60" },
      },
      ReturnValues: "NONE",
    });
  });

  it("delivery: conditional PutItem (absent or expired) with TTL = first seen + 7 days", async () => {
    const { mock, store } = setUp();
    expect(
      await store.recordDelivery({
        integrationId: integration,
        deliveryId: "dlv-42",
        bodySha256: BODY,
        nowMs: T0,
      }),
    ).toEqual({ state: "new" });
    expect(mock.calls[0].name).toBe(PutItemCommand.name);
    expect(mock.calls[0].input).toEqual({
      TableName: TABLE,
      Item: {
        pk: { S: `DLV#${integration}#${sha("dlv-42")}` },
        status: { S: "RECEIVED" },
        bodySha256: { S: BODY },
        firstSeenAt: { N: String(NOW) },
        expiresAt: { N: String(NOW + 7 * 24 * 3600) },
      },
      ConditionExpression: "attribute_not_exists(pk) OR #exp < :now",
      ExpressionAttributeNames: { "#exp": "expiresAt" },
      ExpressionAttributeValues: { ":now": { N: String(NOW) } },
    });
    // No raw delivery id, payload or organization in the item.
    expect(JSON.stringify(mock.calls[0].input)).not.toContain("dlv-42");
  });

  it("delivery seen before: then ONE strongly consistent GetItem", async () => {
    const { mock, store } = setUp();
    const input = { integrationId: integration, deliveryId: "dlv-7", bodySha256: BODY, nowMs: T0 };
    await store.recordDelivery(input);
    await store.recordDelivery(input);
    expect(mock.calls.map((c) => c.name)).toEqual([
      PutItemCommand.name,
      PutItemCommand.name,
      GetItemCommand.name,
    ]);
    expect(mock.calls[2].input).toEqual({
      TableName: TABLE,
      Key: { pk: { S: `DLV#${integration}#${sha("dlv-7")}` } },
      ConsistentRead: true,
      ProjectionExpression: "#s, bodySha256, eventId, expiresAt",
      ExpressionAttributeNames: { "#s": "status" },
    });
  });

  it("mark accepted: conditional on the same body; never changes the TTL", async () => {
    const { mock, store } = setUp();
    const eventId = randomUUID();
    const input = { integrationId: integration, deliveryId: "dlv-9", bodySha256: BODY, nowMs: T0 };
    await store.recordDelivery(input);
    await store.markAccepted({ ...input, eventId });
    expect(mock.calls[1].input).toEqual({
      TableName: TABLE,
      Key: { pk: { S: `DLV#${integration}#${sha("dlv-9")}` } },
      UpdateExpression: EXPRESSIONS.acceptUpdate,
      ConditionExpression: "attribute_exists(pk) AND bodySha256 = :h",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: {
        ":accepted": { S: "ACCEPTED" },
        ":e": { S: eventId },
        ":h": { S: BODY },
      },
    });
    expect(EXPRESSIONS.acceptUpdate).not.toContain("expiresAt");
  });

  it("an item without a valid event id is never treated as accepted", async () => {
    const { mock, store } = setUp();
    const input = { integrationId: integration, deliveryId: "dlv-x", bodySha256: BODY, nowMs: T0 };
    await store.recordDelivery(input);
    const item = mock.items.get(`DLV#${integration}#${sha("dlv-x")}`)!;
    item.status = { S: "ACCEPTED" };
    item.eventId = { S: "not-a-uuid" };
    expect(await store.recordDelivery(input)).toEqual({ state: "received" });
  });
});

describe("DynamoDB edge adapter: failures", () => {
  const input = {
    integrationId: randomUUID(),
    deliveryId: "d",
    bodySha256: BODY,
    nowMs: T0,
  };

  it.each([
    ["ProvisionedThroughputExceededException", "throttled"],
    ["ThrottlingException", "throttled"],
    ["RequestLimitExceeded", "throttled"],
    ["AccessDeniedException", "access_denied"],
    ["UnrecognizedClientException", "access_denied"],
    ["ResourceNotFoundException", "misconfigured"],
    ["ValidationException", "misconfigured"],
    ["InternalServerError", "unavailable"],
    ["ECONNRESET", "unavailable"],
  ])("%s -> EdgeUnavailableError(%s), no AWS message kept", async (name, code) => {
    const { mock, store } = setUp();
    mock.failWith = awsError(name);
    for (const call of [
      () => store.recordDelivery(input),
      () => store.markAccepted({ ...input, eventId: randomUUID() }),
      () =>
        store.hitRateLimit({
          integrationId: input.integrationId,
          bucket: "wh",
          limit: 1,
          nowMs: T0,
        }),
    ]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(EdgeUnavailableError);
      expect((error as EdgeUnavailableError).code).toBe(code);
      expect((error as Error).message).not.toContain("AWS said");
    }
  });

  it("a call that does not answer is aborted after the timeout (code timeout)", async () => {
    const { mock, store } = setUp();
    mock.hang = true;
    const started = Date.now();
    const error = await store.recordDelivery(input).catch((e: unknown) => e);
    expect((error as EdgeUnavailableError).code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("the caller's abort signal is honoured too", async () => {
    const { mock, store } = setUp();
    mock.hang = true;
    const controller = new AbortController();
    const pending = store.recordDelivery(input, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(EdgeUnavailableError);
  });

  it("edgeErrorCode maps abort/timeout errors", () => {
    expect(edgeErrorCode(new DOMException("t", "TimeoutError"))).toBe("timeout");
    expect(edgeErrorCode(new DOMException("a", "AbortError"))).toBe("timeout");
    expect(edgeErrorCode(undefined)).toBe("unavailable");
  });

  it("the real client is built with few retries and no static credentials", async () => {
    const client = createDynamoClient("ap-southeast-2");
    expect(client).toBeInstanceOf(DynamoDBClient);
    expect(await client.config.maxAttempts()).toBe(2);
    expect(await client.config.region()).toBe("ap-southeast-2");
    client.destroy();
  });
});
