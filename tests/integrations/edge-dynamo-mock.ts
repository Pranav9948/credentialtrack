import {
  ConditionalCheckFailedException,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  type AttributeValue,
} from "@aws-sdk/client-dynamodb";
import { EXPRESSIONS, type DynamoSend } from "@/server/integrations/edge/dynamodb";

/**
 * A mocked DynamoDB client for the edge adapter (Stage 13.4): real SDK command objects in, real
 * SDK error classes out. It understands ONLY the adapter's own expressions (anything else fails
 * the test) and applies each write atomically, like DynamoDB does per item. A random delay before
 * each call lets concurrent requests interleave. TTL deletion is NOT simulated: expired items stay,
 * so the adapter's own expiry checks are exercised.
 */
type Item = Record<string, AttributeValue>;
type Cmd = UpdateItemCommand | PutItemCommand | GetItemCommand;

export class MockDynamo {
  readonly items = new Map<string, Item>();
  readonly calls: { name: string; input: Cmd["input"] }[] = [];
  /** Throw this error (an SDK-shaped error) on every call until cleared. */
  failWith: Error | null = null;
  /** Never answer (until aborted). */
  hang = false;
  maxDelayMs = 0;

  readonly client: DynamoSend = {
    send: ((command: Cmd, options?: { abortSignal?: AbortSignal }) =>
      this.send(command, options)) as unknown as DynamoSend["send"],
  };

  private async send(command: Cmd, options?: { abortSignal?: AbortSignal }): Promise<unknown> {
    this.calls.push({ name: command.constructor.name, input: command.input });
    const signal = options?.abortSignal;
    if (this.hang) {
      await new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (this.maxDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * this.maxDelayMs));
    }
    if (signal?.aborted) throw signal.reason;
    if (this.failWith) throw this.failWith;
    // From here on: no await - the change is atomic.
    if (command instanceof PutItemCommand) return this.put(command.input);
    if (command instanceof GetItemCommand) return this.get(command.input);
    if (command instanceof UpdateItemCommand) return this.update(command.input);
    throw new Error("unexpected command");
  }

  private conditionFailed(): never {
    throw new ConditionalCheckFailedException({
      message: "The conditional request failed",
      $metadata: {},
    });
  }

  private put(input: PutItemCommand["input"]) {
    if (input.ConditionExpression !== EXPRESSIONS.deliveryCondition)
      throw new Error("bad condition");
    const pk = input.Item!.pk.S!;
    const existing = this.items.get(pk);
    const now = Number(input.ExpressionAttributeValues![":now"].N);
    if (existing && !(Number(existing.expiresAt.N) < now)) this.conditionFailed();
    this.items.set(pk, structuredClone(input.Item!));
    return {};
  }

  private get(input: GetItemCommand["input"]) {
    if (input.ConsistentRead !== true) throw new Error("GetItem must be consistent");
    const item = this.items.get(input.Key!.pk.S!);
    return item ? { Item: structuredClone(item) } : {};
  }

  private update(input: UpdateItemCommand["input"]) {
    const pk = input.Key!.pk.S!;
    const values = input.ExpressionAttributeValues!;
    const existing = this.items.get(pk);
    if (input.UpdateExpression === EXPRESSIONS.rateUpdate) {
      if (input.ConditionExpression !== EXPRESSIONS.rateCondition) throw new Error("bad condition");
      const hits = existing?.hits ? Number(existing.hits.N) : undefined;
      if (hits !== undefined && !(hits < Number(values[":limit"].N))) this.conditionFailed();
      this.items.set(pk, {
        pk: { S: pk },
        hits: { N: String((hits ?? 0) + Number(values[":one"].N)) },
        expiresAt: existing?.expiresAt ?? values[":exp"],
      });
      return {};
    }
    if (input.UpdateExpression === EXPRESSIONS.acceptUpdate) {
      if (input.ConditionExpression !== EXPRESSIONS.acceptCondition)
        throw new Error("bad condition");
      if (!existing || existing.bodySha256?.S !== values[":h"].S) this.conditionFailed();
      existing.status = values[":accepted"];
      existing.eventId = values[":e"];
      return {};
    }
    throw new Error("unexpected update expression");
  }
}

/** An SDK-shaped service error (name is what the adapter maps). */
export const awsError = (name: string) => Object.assign(new Error("AWS said something"), { name });
