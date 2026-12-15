import "server-only";
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import {
  DELIVERY_TTL_SECONDS,
  EDGE_CALL_TIMEOUT_MS,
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
  type EdgeCallOptions,
  type EdgeErrorCode,
  type EdgeStore,
  type RateHit,
  type RateHitInput,
} from "./store";

/**
 * The DynamoDB EdgeStore (Stage 13.4, design Section 9). Low-level client with explicit
 * attribute types (no lib-dynamodb, decision R1). One table, partition key `pk` (String), no sort
 * key, TTL attribute `expiresAt` (Number, epoch seconds) set in EVERY write that creates an item.
 *
 * Atomicity comes from DynamoDB itself: each operation is ONE conditional write on ONE item, and
 * DynamoDB applies conditional writes on an item one after the other. No read-modify-write in code.
 *
 * Credentials come from the runtime role (Lambda / ECS), never from configuration. IAM (13.8):
 * ingest Lambda PutItem/GetItem/UpdateItem, API Lambda UpdateItem on `RL#` keys only.
 */
export type DynamoSend = Pick<DynamoDBClient, "send">;

export function createDynamoClient(region: string): DynamoDBClient {
  // Few SDK retries: a slow edge must turn into a quick 503 (or a skipped fast path).
  return new DynamoDBClient({ region, maxAttempts: 2 });
}

/** Expressions, kept as constants so tests can check them exactly. */
export const EXPRESSIONS = {
  rateUpdate: "ADD #hits :one SET #exp = if_not_exists(#exp, :exp)",
  rateCondition: "attribute_not_exists(#hits) OR #hits < :limit",
  deliveryCondition: "attribute_not_exists(pk) OR #exp < :now",
  deliveryProjection: "#s, bodySha256, eventId, expiresAt",
  acceptUpdate: "SET #s = :accepted, eventId = :e",
  acceptCondition: "attribute_exists(pk) AND bodySha256 = :h",
} as const;

/** Maps an SDK error to a short code (the AWS message is never kept or logged). */
export function edgeErrorCode(error: unknown): EdgeErrorCode {
  const name = (error as { name?: unknown })?.name;
  switch (name) {
    case "ProvisionedThroughputExceededException":
    case "ThrottlingException":
    case "RequestLimitExceeded":
      return "throttled";
    case "AccessDeniedException":
    case "UnrecognizedClientException":
    case "ExpiredTokenException":
      return "access_denied";
    case "ResourceNotFoundException":
    case "ValidationException":
      return "misconfigured";
    case "AbortError":
    case "TimeoutError":
      return "timeout";
    default:
      return "unavailable";
  }
}

const isConditionFailure = (error: unknown) =>
  (error as { name?: unknown })?.name === "ConditionalCheckFailedException";

const n = (value: number) => ({ N: String(value) });
const s = (value: string) => ({ S: value });

export function createDynamoEdgeStore(
  client: DynamoSend,
  tableName: string,
  settings: { timeoutMs?: number } = {},
): EdgeStore {
  const timeoutMs = settings.timeoutMs ?? EDGE_CALL_TIMEOUT_MS;
  const signalFor = (options?: EdgeCallOptions) =>
    options?.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

  /** Runs one call; a failed condition is returned as `false`, every other error throws. */
  async function attempt<T>(
    call: (sendOptions: { abortSignal: AbortSignal }) => Promise<T>,
    options?: EdgeCallOptions,
  ): Promise<T | false> {
    try {
      return await call({ abortSignal: signalFor(options) });
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw new EdgeUnavailableError(edgeErrorCode(error));
    }
  }

  return {
    kind: "dynamodb",

    async hitRateLimit(input: RateHitInput, options?: EdgeCallOptions): Promise<RateHit> {
      checkRateInput(input);
      const window = rateWindow(input.nowMs);
      const result = await attempt(
        (o) =>
          client.send(
            new UpdateItemCommand({
              TableName: tableName,
              Key: { pk: s(rateKey(input.integrationId, input.bucket, window.minute)) },
              UpdateExpression: EXPRESSIONS.rateUpdate,
              ConditionExpression: EXPRESSIONS.rateCondition,
              ExpressionAttributeNames: { "#hits": "hits", "#exp": "expiresAt" },
              ExpressionAttributeValues: {
                ":one": n(1),
                ":exp": n(window.expiresAt),
                ":limit": n(input.limit),
              },
              ReturnValues: "NONE",
            }),
            o,
          ),
        options,
      );
      return { allowed: result !== false, retryAfterSeconds: window.retryAfterSeconds };
    },

    async recordDelivery(input: DeliveryInput, options?: EdgeCallOptions): Promise<DeliverySeen> {
      checkDelivery(input);
      const key = deliveryKey(input.integrationId, input.deliveryId);
      const now = epochSeconds(input.nowMs);
      const created = await attempt(
        (o) =>
          client.send(
            new PutItemCommand({
              TableName: tableName,
              Item: {
                pk: s(key),
                status: s("RECEIVED"),
                bodySha256: s(input.bodySha256),
                firstSeenAt: n(now),
                expiresAt: n(now + DELIVERY_TTL_SECONDS),
              },
              // An expired item that DynamoDB has not deleted yet counts as absent.
              ConditionExpression: EXPRESSIONS.deliveryCondition,
              ExpressionAttributeNames: { "#exp": "expiresAt" },
              ExpressionAttributeValues: { ":now": n(now) },
            }),
            o,
          ),
        options,
      );
      if (created !== false) return { state: "new" };

      const found = await attempt(
        (o) =>
          client.send(
            new GetItemCommand({
              TableName: tableName,
              Key: { pk: s(key) },
              ConsistentRead: true,
              ProjectionExpression: EXPRESSIONS.deliveryProjection,
              ExpressionAttributeNames: { "#s": "status" },
            }),
            o,
          ),
        options,
      );
      const item = found === false ? undefined : found.Item;
      // Deleted or expired meanwhile, or not (yet) accepted: PostgreSQL decides.
      if (!item || Number(item.expiresAt?.N ?? 0) < now) return { state: "received" };
      const eventId = item.eventId?.S;
      if (item.status?.S === "ACCEPTED" && isEventId(eventId)) {
        return { state: "accepted", eventId, sameBody: item.bodySha256?.S === input.bodySha256 };
      }
      return { state: "received" };
    },

    async markAccepted(
      input: DeliveryInput & { eventId: string },
      options?: EdgeCallOptions,
    ): Promise<void> {
      checkDelivery(input);
      if (!isEventId(input.eventId)) throw new TypeError("eventId must be a uuid");
      // A failed condition (item gone, or another body) is fine: PostgreSQL stays authoritative.
      await attempt(
        (o) =>
          client.send(
            new UpdateItemCommand({
              TableName: tableName,
              Key: { pk: s(deliveryKey(input.integrationId, input.deliveryId)) },
              UpdateExpression: EXPRESSIONS.acceptUpdate,
              ConditionExpression: EXPRESSIONS.acceptCondition,
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":accepted": s("ACCEPTED"),
                ":e": s(input.eventId),
                ":h": s(input.bodySha256),
              },
            }),
            o,
          ),
        options,
      );
    },
  };
}
