import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { generateSigningSecret, sealSigningSecret } from "@/server/integrations/envelope";
import { KmsError, type KmsDecryptor } from "@/server/integrations/kms";
import { FakeKms } from "@/server/integrations/kms-fake";
import {
  MAX_BODY_BYTES,
  SECRET_CACHE_MS,
  SecretCache,
  createIngestService,
} from "@/server/integrations/webhooks/ingest";
import { signWebhook } from "@/server/integrations/webhooks/signature";
import type {
  EncryptedSigningSecret,
  IngestStore,
  RecordedEvent,
} from "@/server/integrations/webhooks/store";
import { captureLogs } from "@/server/log/logger";

/**
 * Stage 13.3: the ingest service with an in-memory store that behaves like the 0049 database
 * functions, and the fake KMS. (tests/db/webhook-ingest.test.ts runs it against PostgreSQL.)
 */
const kms = new FakeKms("unit-test-fake-kms-key-0123456789abcdef");

interface FakeIntegration {
  publicId: string;
  integrationId: string;
  organizationId: string;
  allowed: string[];
  active: boolean;
  secrets: (EncryptedSigningSecret & { plaintext: string; usable: boolean })[];
}

class MemoryStore implements IngestStore {
  integrations: FakeIntegration[] = [];
  events = new Map<string, { eventId: string; sha: string; payload: unknown }>();
  failNext: "resolve" | "record" | null = null;
  calls = { resolve: 0, secrets: 0, record: 0 };

  async resolveIntegration(publicId: string) {
    this.calls.resolve++;
    if (this.failNext === "resolve") {
      this.failNext = null;
      throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    }
    const i = this.integrations.find((x) => x.publicId === publicId && x.active);
    return i
      ? {
          integrationId: i.integrationId,
          organizationId: i.organizationId,
          allowedEventTypes: i.allowed,
        }
      : null;
  }
  async activeSigningSecrets(integrationId: string) {
    this.calls.secrets++;
    const i = this.integrations.find((x) => x.integrationId === integrationId);
    return (i?.secrets ?? []).filter((s) => s.usable);
  }
  async recordEvent(input: Parameters<IngestStore["recordEvent"]>[0]): Promise<RecordedEvent> {
    this.calls.record++;
    if (this.failNext === "record") {
      this.failNext = null;
      throw Object.assign(new Error("timeout"), { code: "57014" });
    }
    const i = this.integrations.find((x) => x.integrationId === input.integrationId)!;
    if (!i.active || !i.secrets.some((s) => s.secretId === input.secretId && s.usable)) {
      throw Object.assign(new Error("integration_inactive"), { code: "42501" });
    }
    const key = `${input.integrationId}:${input.deliveryId}`;
    const existing = this.events.get(key);
    if (existing) {
      return {
        eventId: existing.eventId,
        status: "pending",
        duplicate: true,
        payloadConflict: existing.sha !== input.payloadSha256,
      };
    }
    const eventId = randomUUID();
    this.events.set(key, { eventId, sha: input.payloadSha256, payload: input.payload });
    return { eventId, status: "pending", duplicate: false, payloadConflict: false };
  }
}

async function makeIntegration(store: MemoryStore, allowed = ["ping", "enrollment.requested"]) {
  const integration: FakeIntegration = {
    publicId: `int_${randomUUID().replace(/-/g, "").slice(0, 22)}`,
    integrationId: randomUUID(),
    organizationId: randomUUID(),
    allowed,
    active: true,
    secrets: [],
  };
  store.integrations.push(integration);
  return integration;
}

async function addSecret(i: FakeIntegration, decryptOver: FakeKms = kms) {
  const secretId = randomUUID();
  const plaintext = generateSigningSecret();
  const sealed = await sealSigningSecret(
    decryptOver,
    { organizationId: i.organizationId, integrationId: i.integrationId, secretId },
    plaintext,
  );
  i.secrets.unshift({
    ...sealed,
    secretId,
    organizationId: i.organizationId,
    version: i.secrets.length + 1,
    plaintext,
    usable: true,
  });
  return i.secrets[0];
}

const ping = Buffer.from('{"type":"ping","data":{}}');
let clock = 1_800_000_000_000;

function request(
  i: FakeIntegration,
  secret: string,
  deliveryId: string,
  body: Buffer = ping,
  extra: Record<string, string> = {},
) {
  return {
    publicId: i.publicId,
    headers: new Headers({
      ...signWebhook(secret, deliveryId, body, Math.floor(clock / 1000)),
      ...extra,
    }),
    rawBody: body,
  };
}

let store: MemoryStore;
let decryptCalls: number;
let failDecrypt: KmsError | null;
const countingKms: KmsDecryptor = {
  async decrypt(encryptedDataKey, context) {
    decryptCalls++;
    if (failDecrypt) throw failDecrypt;
    return kms.decrypt(encryptedDataKey, context);
  },
};
let edge: FakeEdgeStore;
const service = (webhookRateLimit?: number) =>
  createIngestService({ store, decryptor: countingKms, edge, webhookRateLimit, now: () => clock });

beforeEach(() => {
  store = new MemoryStore();
  edge = new FakeEdgeStore();
  decryptCalls = 0;
  failDecrypt = null;
  clock = 1_800_000_000_000;
});

describe("webhook ingest service", () => {
  it("accepts a valid delivery once (202), then reports the duplicate (200, same id)", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    const first = await svc.ingest(request(i, s.plaintext, "dlv-1"));
    expect(first.status).toBe(202);
    const eventId = (first.body as { data: { eventId: string } }).data.eventId;
    expect(first.body).toEqual({ data: { eventId, status: "pending" } });
    const again = await svc.ingest(request(i, s.plaintext, "dlv-1"));
    expect(again).toEqual({ status: 200, body: { data: { eventId, status: "duplicate" } } });
    expect(store.events.size).toBe(1);
    expect(store.events.get(`${i.integrationId}:dlv-1`)!.payload).toEqual({}); // ping has no data
  });

  it("same delivery id with a different body -> 409 delivery_id_reused (original kept)", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    await svc.ingest(request(i, s.plaintext, "dlv-1"));
    const other = Buffer.from('{"type":"ping","data":{} }');
    const result = await svc.ingest(request(i, s.plaintext, "dlv-1", other));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: "delivery_id_reused" } });
    expect(store.events.size).toBe(1);
  });

  it("concurrent duplicates: exactly one is new", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => svc.ingest(request(i, s.plaintext, "dlv-same"))),
    );
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(4);
  });

  it.each([
    ["wrong secret", async (i: FakeIntegration) => request(i, generateSigningSecret(), "d")],
    [
      "tampered body",
      async (i: FakeIntegration, secret: string) => ({
        ...request(i, secret, "d"),
        rawBody: Buffer.from('{"type":"ping","data":{"x":1}}'),
      }),
    ],
    [
      "expired timestamp",
      async (i: FakeIntegration, secret: string) => {
        const r = request(i, secret, "d");
        clock += 301_000;
        return r;
      },
    ],
    [
      "missing signature",
      async (i: FakeIntegration, secret: string) => {
        const r = request(i, secret, "d");
        r.headers.delete("x-ct-signature");
        return r;
      },
    ],
    [
      "unknown integration",
      async (i: FakeIntegration, secret: string) => ({
        ...request(i, secret, "d"),
        publicId: "int_" + "Z".repeat(22),
      }),
    ],
    [
      "malformed public id",
      async (i: FakeIntegration, secret: string) => ({
        ...request(i, secret, "d"),
        publicId: "../x",
      }),
    ],
  ])("401 invalid_signature for %s, and nothing stored", async (_label, build) => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const result = await service().ingest(await build(i, s.plaintext));
    expect(result).toEqual({
      status: 401,
      body: {
        error: { code: "invalid_signature", message: "The request could not be authenticated." },
      },
    });
    expect(store.events.size).toBe(0);
  });

  it("header problems are refused before the database or KMS is touched", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const r = request(i, s.plaintext, "d");
    clock += 10 * 60_000;
    expect((await service().ingest(r)).status).toBe(401);
    expect(store.calls.resolve).toBe(0);
    expect(decryptCalls).toBe(0);
  });

  it("disabled integration and revoked secret are refused (PostgreSQL decides)", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    expect((await svc.ingest(request(i, s.plaintext, "a"))).status).toBe(202);
    s.usable = false; // revoked
    expect((await svc.ingest(request(i, s.plaintext, "b"))).status).toBe(401);
    s.usable = true;
    i.active = false; // disabled
    expect((await svc.ingest(request(i, s.plaintext, "c"))).status).toBe(401);
  });

  it("rotation: both the new and the retiring secret verify", async () => {
    const i = await makeIntegration(store);
    const old = await addSecret(i);
    const fresh = await addSecret(i);
    const svc = service();
    expect((await svc.ingest(request(i, old.plaintext, "old"))).status).toBe(202);
    expect((await svc.ingest(request(i, fresh.plaintext, "new"))).status).toBe(202);
  });

  it("cross-tenant: another integration's secret never verifies, even with a valid signature", async () => {
    const a = await makeIntegration(store);
    const b = await makeIntegration(store);
    const secretA = await addSecret(a);
    await addSecret(b);
    const result = await service().ingest(request(b, secretA.plaintext, "x"));
    expect(result.status).toBe(401);
    expect(store.events.size).toBe(0);
  });

  it("cross-tenant: a ciphertext copied to another integration cannot be decrypted", async () => {
    const a = await makeIntegration(store);
    const b = await makeIntegration(store);
    const secretA = await addSecret(a);
    // Same encrypted row placed under integration B (context mismatch -> KMS/GCM refuse).
    b.secrets.push({ ...secretA, organizationId: b.organizationId });
    const result = await service().ingest(request(b, secretA.plaintext, "x"));
    expect(result.status).toBe(401);
  });

  it("422 invalid_payload with field paths only; 415 for non-JSON; 413 for > 64 KB", async () => {
    const i = await makeIntegration(store, ["ping"]);
    const s = await addSecret(i);
    const svc = service();
    const enroll = Buffer.from(
      JSON.stringify({ type: "enrollment.requested", data: { cohortId: "x", learnerId: "y" } }),
    );
    expect(await svc.ingest(request(i, s.plaintext, "a", enroll))).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_payload", fields: ["type"] } },
    });
    const pii = Buffer.from(JSON.stringify({ type: "ping", data: { patientName: "Jane Doe" } }));
    const piiResult = await svc.ingest(request(i, s.plaintext, "b", pii));
    expect(piiResult).toMatchObject({ status: 422, body: { error: { fields: ["data"] } } });
    expect(JSON.stringify(piiResult)).not.toContain("Jane Doe");

    const notJson = Buffer.from("type=ping");
    expect((await svc.ingest(request(i, s.plaintext, "c", notJson))).status).toBe(415);
    const wrongType = request(i, s.plaintext, "d", ping, { "content-type": "text/plain" });
    expect((await svc.ingest(wrongType)).status).toBe(415);
    const big = Buffer.alloc(MAX_BODY_BYTES + 1, 32);
    expect((await svc.ingest(request(i, s.plaintext, "e", big))).status).toBe(413);
    expect(store.events.size).toBe(0);
  });

  it("decrypted secrets are cached for 5 minutes per secret, then decrypted again", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    await svc.ingest(request(i, s.plaintext, "1"));
    await svc.ingest(request(i, s.plaintext, "2"));
    expect(decryptCalls).toBe(1);
    clock += SECRET_CACHE_MS + 1;
    await svc.ingest(request(i, s.plaintext, "3"));
    expect(decryptCalls).toBe(2);
  });

  it("a cached secret that was revoked meanwhile is not used", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    expect((await svc.ingest(request(i, s.plaintext, "1"))).status).toBe(202);
    s.usable = false;
    expect((await svc.ingest(request(i, s.plaintext, "2"))).status).toBe(401);
  });

  it("failures: database unavailable -> 503 + Retry-After; KMS unavailable -> 503; KMS denied -> 401", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    store.failNext = "resolve";
    expect(await svc.ingest(request(i, s.plaintext, "1"))).toMatchObject({
      status: 503,
      retryAfterSeconds: 30,
      body: { error: { code: "temporarily_unavailable" } },
    });
    failDecrypt = new KmsError("unavailable");
    expect((await svc.ingest(request(i, s.plaintext, "2"))).status).toBe(503);
    failDecrypt = new KmsError("access_denied");
    expect((await svc.ingest(request(i, s.plaintext, "3"))).status).toBe(401);
    failDecrypt = null;
    store.failNext = "record";
    expect((await svc.ingest(request(i, s.plaintext, "4"))).status).toBe(503);
    // The sender retries the same delivery: accepted once.
    expect((await svc.ingest(request(i, s.plaintext, "4"))).status).toBe(202);
    expect(store.events.size).toBe(1);
  });

  it("logs carry no body, signature, secret or delivery id", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    const body = Buffer.from(
      JSON.stringify({ type: "ping", data: { leak: "patient-record-XYZ" } }),
    );
    const good = request(i, s.plaintext, "delivery-abc-123");
    const { text } = await captureLogs(async () => {
      await svc.ingest(good);
      await svc.ingest(request(i, s.plaintext, "delivery-abc-123"));
      await svc.ingest(request(i, s.plaintext, "delivery-xyz-999", body));
      await svc.ingest(request(i, generateSigningSecret(), "delivery-bad-1"));
    });
    expect(text).toContain("Webhook accepted");
    expect(text).toContain("Webhook duplicate");
    expect(text).toContain("Webhook rejected");
    for (const forbidden of [
      s.plaintext,
      good.headers.get("x-ct-signature")!,
      "delivery-abc-123",
      "delivery-xyz-999",
      "patient-record-XYZ",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe("SecretCache", () => {
  it("expires entries and zeroes them", () => {
    const cache = new SecretCache(1000);
    const secret = Buffer.from("abc");
    cache.set("k", secret, 0);
    expect(cache.get("k", 999)).toBe(secret);
    expect(cache.get("k", 1000)).toBeUndefined();
    expect(secret.equals(Buffer.alloc(3))).toBe(true);
    expect(cache.size).toBe(0);
  });
});

describe("webhook ingest: edge state (Stage 13.4)", () => {
  it("rate limit per integration: 429 + Retry-After; no row; a new minute starts again", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service(3);
    clock = Date.UTC(2027, 0, 4, 10, 0, 20);
    for (const d of ["r1", "r2", "r3"]) {
      expect((await svc.ingest(request(i, s.plaintext, d))).status).toBe(202);
    }
    const limited = await svc.ingest(request(i, s.plaintext, "r4"));
    expect(limited).toEqual({
      status: 429,
      body: {
        error: {
          code: "rate_limited",
          message: "Too many webhooks for this integration. Please retry later.",
        },
      },
      retryAfterSeconds: 40,
    });
    expect(store.events.size).toBe(3);
    clock += 40_000;
    expect((await svc.ingest(request(i, s.plaintext, "r4"))).status).toBe(202);
  });

  it("only authenticated requests count: bad signatures never use up the limit", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service(2);
    for (let n = 0; n < 10; n++) {
      expect((await svc.ingest(request(i, generateSigningSecret(), `bad-${n}`))).status).toBe(401);
    }
    expect((await svc.ingest(request(i, s.plaintext, "ok-1"))).status).toBe(202);
    expect((await svc.ingest(request(i, s.plaintext, "ok-2"))).status).toBe(202);
  });

  it("tenant isolation: one integration's limit and delivery ids never affect another", async () => {
    const a = await makeIntegration(store);
    const sa = await addSecret(a);
    const b = await makeIntegration(store);
    const sb = await addSecret(b);
    const svc = service(1);
    expect((await svc.ingest(request(a, sa.plaintext, "same-id"))).status).toBe(202);
    expect((await svc.ingest(request(a, sa.plaintext, "other"))).status).toBe(429);
    const atB = await svc.ingest(request(b, sb.plaintext, "same-id"));
    expect(atB.status).toBe(202);
    expect(store.events.size).toBe(2);
  });

  it("fast path: an accepted duplicate is answered from the edge, without PostgreSQL", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    const first = await svc.ingest(request(i, s.plaintext, "fp-1"));
    const eventId = (first.body as { data: { eventId: string } }).data.eventId;
    const records = store.calls.record;
    const again = await svc.ingest(request(i, s.plaintext, "fp-1"));
    expect(again).toEqual({ status: 200, body: { data: { eventId, status: "duplicate" } } });
    const reused = await svc.ingest(
      request(i, s.plaintext, "fp-1", Buffer.from('{"type":"ping","data":{} }')),
    );
    expect(reused.status).toBe(409);
    expect(store.calls.record).toBe(records);
  });

  it("the fast path never skips authentication: disabled, revoked or bad signature -> 401", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    expect((await svc.ingest(request(i, s.plaintext, "sec-1"))).status).toBe(202);
    expect((await svc.ingest(request(i, generateSigningSecret(), "sec-1"))).status).toBe(401);
    s.usable = false;
    expect((await svc.ingest(request(i, s.plaintext, "sec-1"))).status).toBe(401);
    s.usable = true;
    i.active = false;
    expect((await svc.ingest(request(i, s.plaintext, "sec-1"))).status).toBe(401);
  });

  it("edge down for the rate limit: 503 + Retry-After, nothing stored; auth still refuses first", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    edge.fail.hitRateLimit = "unavailable";
    const { result, text } = await captureLogs(() => svc.ingest(request(i, s.plaintext, "o-1")));
    expect(result).toMatchObject({
      status: 503,
      body: { error: { code: "temporarily_unavailable" } },
      retryAfterSeconds: 30,
    });
    expect(text).toContain("Edge store unavailable; webhook refused");
    expect(store.calls.record).toBe(0);
    expect(store.events.size).toBe(0);
    // An outage never turns a bad request into anything but a refusal.
    expect((await svc.ingest(request(i, generateSigningSecret(), "o-2"))).status).toBe(401);
    i.active = false;
    expect((await svc.ingest(request(i, s.plaintext, "o-3"))).status).toBe(401);
    // Recovered.
    i.active = true;
    edge.fail = {};
    expect((await svc.ingest(request(i, s.plaintext, "o-1"))).status).toBe(202);
  });

  it("edge down for duplicate detection: PostgreSQL decides (202, then 200 / 409)", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    edge.fail.recordDelivery = "throttled";
    edge.fail.markAccepted = "throttled";
    const first = await svc.ingest(request(i, s.plaintext, "pg-1"));
    expect(first.status).toBe(202);
    const again = await svc.ingest(request(i, s.plaintext, "pg-1"));
    expect(again.status).toBe(200);
    expect((again.body as { data: { eventId: string } }).data.eventId).toBe(
      (first.body as { data: { eventId: string } }).data.eventId,
    );
    const other = Buffer.from('{"type":"ping","data":{} }');
    expect((await svc.ingest(request(i, s.plaintext, "pg-1", other))).status).toBe(409);
    expect(store.calls.record).toBe(3);
  });

  it("mark-accepted failed: the next duplicate goes to PostgreSQL (same event id)", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    edge.fail.markAccepted = "unavailable";
    const { result: first, text } = await captureLogs(() =>
      svc.ingest(request(i, s.plaintext, "ma-1")),
    );
    expect(first.status).toBe(202);
    expect(text).toContain("Edge record not marked accepted");
    edge.fail = {};
    const again = await svc.ingest(request(i, s.plaintext, "ma-1"));
    expect(again.status).toBe(200);
    expect(store.calls.record).toBe(2);
    // ...and from then on the edge answers.
    await svc.ingest(request(i, s.plaintext, "ma-1"));
    expect(store.calls.record).toBe(2);
  });

  it("PostgreSQL failed after the edge recorded RECEIVED: the retry is not blocked", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    store.failNext = "record";
    expect((await svc.ingest(request(i, s.plaintext, "rc-1"))).status).toBe(503);
    expect((await svc.ingest(request(i, s.plaintext, "rc-1"))).status).toBe(202);
    expect(store.events.size).toBe(1);
  });

  it("an expired edge record (after 7 days) falls back to PostgreSQL's duplicate check", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service();
    const first = await svc.ingest(request(i, s.plaintext, "old-1"));
    clock += (7 * 24 * 3600 + 1) * 1000;
    const records = store.calls.record;
    const later = await svc.ingest(request(i, s.plaintext, "old-1"));
    expect(later).toEqual({
      status: 200,
      body: {
        data: {
          eventId: (first.body as { data: { eventId: string } }).data.eventId,
          status: "duplicate",
        },
      },
    });
    expect(store.calls.record).toBe(records + 1);
  });

  it("concurrent deliveries against a small limit: exactly `limit` are accepted", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    const svc = service(4);
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, n) => svc.ingest(request(i, s.plaintext, `c-${n}`))),
    );
    expect(results.filter((r) => r.status === 202)).toHaveLength(4);
    expect(results.filter((r) => r.status === 429)).toHaveLength(8);
    expect(store.events.size).toBe(4);
  });

  it("a full in-memory edge store answers like an outage (503), never grows", async () => {
    const i = await makeIntegration(store);
    const s = await addSecret(i);
    edge = new FakeEdgeStore({ maxItems: 2 });
    const svc = service();
    expect((await svc.ingest(request(i, s.plaintext, "f-1"))).status).toBe(202); // RL + DLV
    expect((await svc.ingest(request(i, s.plaintext, "f-2"))).status).toBe(202); // DLV skipped
    expect(edge.size).toBe(2);
  });
});
