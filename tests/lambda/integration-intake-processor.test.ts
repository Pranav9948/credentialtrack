import { describe, expect, it, vi } from "vitest";
import { AwsConfigError } from "@/lambda/aws-runtime";
import {
  END_MARGIN_MS,
  createCleanupHandler,
  createProcessorHandler,
  processorPoolConfig,
} from "@/lambda/integration-processor";
import {
  createWebhookHandler,
  handler as webhookHandler,
  kmsSettings,
  toIngestRequest,
} from "@/lambda/integration-webhook";
import type { ClaimedEvent, ProcessorStore } from "@/server/integrations/processor/store";
import type { ProcessorLogger } from "@/server/integrations/processor/worker";
import type { IngestRequest, IngestResponse } from "@/server/integrations/webhooks/ingest";
import { captureLogs } from "@/server/log/logger";

/** Stage 13.8: the webhook and processor Lambda entry files (event shape: HTTP API, format 2.0). */
const BODY = '{"type":"ping","data":{"note":"é"}}';
const EVENT = {
  routeKey: "POST /v1/webhooks/{integrationId}",
  headers: { "x-ct-signature": "v1=abc", "Content-Type": "application/json" },
  pathParameters: { integrationId: "int_7Hq2xV9cLm3Rt8Wp5Zk1Ab" },
  body: BODY,
  isBase64Encoded: false,
};
const SECRET_TEXT = "postgres://user:pw@host whsec_abc";

describe("webhook Lambda", () => {
  it("hands over the path name, the headers and the exact signed bytes", () => {
    const plain = toIngestRequest(EVENT);
    expect(plain.publicId).toBe("int_7Hq2xV9cLm3Rt8Wp5Zk1Ab");
    expect(plain.headers.get("X-CT-Signature")).toBe("v1=abc");
    expect(plain.headers.get("content-type")).toBe("application/json");
    expect(plain.headers.get("x-ct-timestamp")).toBeNull();
    const encoded = { ...EVENT, body: Buffer.from(BODY).toString("base64"), isBase64Encoded: true };
    for (const e of [EVENT, encoded]) {
      expect(Buffer.from(toIngestRequest(e).rawBody).equals(Buffer.from(BODY))).toBe(true);
    }
    expect(toIngestRequest({})).toMatchObject({ publicId: "" });
  });

  it("returns the service's status, body and waiting time", async () => {
    const answers: IngestResponse[] = [
      { status: 202, body: { data: { eventId: "e-1", status: "pending" } } },
      {
        status: 429,
        body: { error: { code: "rate_limited", message: "m" } },
        retryAfterSeconds: 7,
      },
    ];
    const ingest = vi.fn(async (request: IngestRequest) => {
      void request;
      return answers.shift()!;
    });
    const handler = createWebhookHandler(async () => ({ ingest }));
    const accepted = await handler(EVENT);
    expect(accepted).toEqual({
      statusCode: 202,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: '{"data":{"eventId":"e-1","status":"pending"}}',
    });
    expect((await handler(EVENT)).headers["retry-after"]).toBe("7");
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it.each<[string, () => Promise<{ ingest: () => Promise<never> }>, object]>([
    [
      "a missing setting",
      async () => {
        throw new AwsConfigError("DATABASE_URL", SECRET_TEXT);
      },
      { code: "DATABASE_URL" },
    ],
    [
      "a failed start",
      async () => {
        throw Object.assign(new Error(SECRET_TEXT), { code: "ENOTFOUND" });
      },
      { code: "startup_failed", errorCode: "ENOTFOUND" },
    ],
    [
      "an unexpected error",
      async () => ({
        ingest: async () => {
          throw new TypeError(SECRET_TEXT);
        },
      }),
      { code: "unexpected", errorType: "TypeError" },
    ],
  ])("%s gives 503 and a log line without any text of the error", async (_n, service, fields) => {
    const { result, lines, text } = await captureLogs(() => createWebhookHandler(service)(EVENT));
    expect(result.statusCode).toBe(503);
    expect(result.headers["retry-after"]).toBe("30");
    expect(lines[0]).toMatchObject(fields);
    expect(text + JSON.stringify(result)).not.toMatch(/whsec|postgres|int_7H/);
  });

  it("without any settings the real handler answers 503 on every call", async () => {
    vi.stubEnv("DATABASE_URL", "");
    try {
      for (let i = 0; i < 2; i++) {
        const { result, lines } = await captureLogs(() => webhookHandler(EVENT));
        expect(result.statusCode).toBe(503);
        expect(lines[0]).toMatchObject({ code: "DATABASE_URL" });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("accepts only a key ARN of its own region", () => {
    const ok = {
      INTEGRATIONS_AWS_REGION: "ap-southeast-2",
      INTEGRATIONS_KMS_KEY_ARN: "arn:aws:kms:ap-southeast-2:123456789012:key/abc-1",
    };
    expect(kmsSettings(ok).keyArn).toBe(ok.INTEGRATIONS_KMS_KEY_ARN);
    for (const bad of [
      {},
      { ...ok, INTEGRATIONS_AWS_REGION: "us-east-1" },
      { ...ok, INTEGRATIONS_KMS_KEY_ARN: "arn:aws:kms:ap-southeast-2:123456789012:alias/abc" },
    ]) {
      expect(() => kmsSettings(bad)).toThrow(AwsConfigError);
    }
  });
});

describe("processor Lambda", () => {
  const event: ClaimedEvent = { eventId: "e1", claimToken: "t", eventType: "ping" };
  const setup = (over: Partial<ProcessorStore> = {}, claims = 1) => {
    const lines: Record<string, unknown>[] = [];
    const write = (fields: Record<string, unknown>) => void lines.push(fields);
    const log: ProcessorLogger = { info: write, warn: write, error: write };
    const store: ProcessorStore = {
      claimOne: async () => (claims-- > 0 ? event : null),
      process: async () => ({ outcome: "pong" }),
      fail: async () => ({ status: "retrying", nextAttemptAt: null }),
      ...over,
    };
    return { lines, log, store, run: createProcessorHandler({ getStore: async () => store, log }) };
  };
  const context = (ms: number) => ({ getRemainingTimeInMillis: () => ms });

  it("processes what is due and returns the counts", async () => {
    const s = await setup().run(undefined, context(180_000));
    expect(s).toMatchObject({ claimed: 1, succeeded: 1, stopped: "idle" });
  });

  it("claims nothing when the time left is only enough for the end of a run", async () => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 10));
    try {
      const claimOne = vi.fn(async () => null);
      const s = await setup({ claimOne }).run(undefined, context(END_MARGIN_MS));
      expect(s.stopped).toBe("budget");
      expect(claimOne).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a failed event is not a failed run; an unreadable queue is", async () => {
    const broken = async () => {
      throw Object.assign(new Error(SECRET_TEXT), { code: "ECONNREFUSED" });
    };
    expect(await setup({ process: broken }).run()).toMatchObject({ retrying: 1 });
    const t = setup({ claimOne: broken });
    await expect(t.run()).rejects.toThrow("The event queue could not be read");
    expect(JSON.stringify(t.lines)).toContain("db_unavailable");
    expect(JSON.stringify(t.lines)).not.toContain("whsec");
  });

  it("a failed start ends with a fixed text for both functions", async () => {
    const { lines, log } = setup();
    const getStore = async () => {
      throw Object.assign(new Error(SECRET_TEXT), { code: "ENOTFOUND" });
    };
    for (const run of [
      createProcessorHandler({ getStore, log }),
      createCleanupHandler({ getStore, log }),
    ]) {
      await expect(run()).rejects.toThrow(/^The event processor cannot start$/);
    }
    expect(lines[0]).toMatchObject({ code: "startup_failed", errorCode: "ENOTFOUND" });
    expect(JSON.stringify(lines)).not.toContain("whsec");
  });

  it("the clean-up runs once, logs counts, and fails loudly", async () => {
    const { lines, log } = setup();
    const counts = {
      payloadsPurged: 1,
      eventsDeleted: 2,
      idempotencyKeysDeleted: 3,
      secretsRetired: 4,
    };
    const cleanup = vi.fn(async () => counts);
    await createCleanupHandler({ getStore: async () => ({ cleanup }), log })();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([counts]);
    const fails = async () => {
      throw new Error(SECRET_TEXT);
    };
    await expect(
      createCleanupHandler({ getStore: async () => ({ cleanup: fails }), log })(),
    ).rejects.toThrow(/^The retention clean-up failed$/);
  });

  it("uses one connection, and PostgreSQL's time limit ends before the driver's", () => {
    const c = processorPoolConfig("postgres://x", 30_000);
    expect(c.max).toBe(1);
    expect(c.statement_timeout).toBeLessThan(c.query_timeout as number);
  });
});
