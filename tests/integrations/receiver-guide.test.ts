import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDelivery } from "@/server/automation/deliveries";
import type { ClaimedDelivery, SealedDeliverySecret } from "@/server/automation/store";
import { generateSigningSecret, sealOutgoingSigningSecret } from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import { computeSignature } from "@/server/integrations/webhooks/signature";

/**
 * Stage 15.8: the JavaScript receiver example of docs/integrator-guide.md Section 7 is run as
 * written, against requests signed by the REAL backend signer (signDelivery), including the
 * two signatures of a rotation. If the guide and the signer drift apart, this test fails.
 */
type Verify = (
  secret: string,
  headers: Record<string, string>,
  rawBody: Buffer,
  nowSeconds?: number,
) => { ok: true; deliveryId: string } | { ok: false; reason: string };

const kms = new FakeKms("receiver-guide-test-fake-kms-key-0123456789");
let verify: Verify;
let dir: string;

beforeAll(async () => {
  const guide = readFileSync(join(process.cwd(), "docs", "integrator-guide.md"), "utf8");
  const marker = guide.indexOf("<!-- receiver-example:");
  expect(marker).toBeGreaterThan(0);
  const block = /```js\n([\s\S]*?)```/.exec(guide.slice(marker));
  expect(block).not.toBeNull();
  dir = mkdtempSync(join(tmpdir(), "ct-receiver-"));
  const file = join(dir, "receiver.mjs");
  writeFileSync(file, block![1]);
  verify = (await import(pathToFileURL(file).href)).verifyCredentialTrackWebhook;
  expect(typeof verify).toBe("function");
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function sealed(organizationId: string, endpointId: string, secret: string, version: number) {
  const secretId = randomUUID();
  const s = await sealOutgoingSigningSecret(kms, { organizationId, endpointId, secretId }, secret);
  return { secretId, version, ...s } satisfies SealedDeliverySecret & { kmsKeyArn: string };
}

async function signedRequest(secrets: string[], now: number) {
  const organizationId = randomUUID();
  const endpointId = randomUUID();
  const delivery: ClaimedDelivery = {
    deliveryId: randomUUID(),
    claimToken: randomUUID(),
    attempt: 1,
    organizationId,
    endpointId,
    url: "https://hooks.receiver-test.com/ct",
    eventId: randomUUID(),
    eventType: "certificate.issued",
    occurredAt: new Date("2026-12-19T06:00:00.000Z"),
    data: { certificateId: randomUUID(), learnerId: randomUUID() },
  };
  const keys = await Promise.all(
    secrets.map((s, i) => sealed(organizationId, endpointId, s, i + 1)),
  );
  return signDelivery(delivery, keys, kms, now);
}

describe("receiver guide example (docs/integrator-guide.md Section 7)", () => {
  const now = 1_797_500_000;

  it("accepts a request signed by the backend, and only with the right secret", async () => {
    const secret = generateSigningSecret();
    const req = await signedRequest([secret], now);
    const body = Buffer.from(req.body, "utf8");
    expect(verify(secret, req.headers, body, now)).toEqual({
      ok: true,
      deliveryId: req.deliveryId,
    });
    expect(verify(generateSigningSecret(), req.headers, body, now)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("rotation: both the old and the new secret verify the same request (two v1= values)", async () => {
    const oldSecret = generateSigningSecret();
    const newSecret = generateSigningSecret();
    const req = await signedRequest([newSecret, oldSecret], now);
    expect(req.headers["x-ct-signature"].split(",")).toHaveLength(2);
    const body = Buffer.from(req.body, "utf8");
    expect(verify(oldSecret, req.headers, body, now).ok).toBe(true);
    expect(verify(newSecret, req.headers, body, now).ok).toBe(true);
  });

  it("after the old secret is revoked, only the new one verifies", async () => {
    const oldSecret = generateSigningSecret();
    const newSecret = generateSigningSecret();
    const req = await signedRequest([newSecret], now);
    const body = Buffer.from(req.body, "utf8");
    expect(verify(oldSecret, req.headers, body, now)).toMatchObject({ ok: false });
    expect(verify(newSecret, req.headers, body, now).ok).toBe(true);
  });

  it("refuses a changed body, delivery id or timestamp, and old or future messages", async () => {
    const secret = generateSigningSecret();
    const req = await signedRequest([secret], now);
    const body = Buffer.from(req.body, "utf8");
    const changed = Buffer.from(req.body.replace("certificate.issued", "certificate.revoked"));
    expect(verify(secret, req.headers, changed, now)).toMatchObject({ reason: "signature" });
    expect(
      verify(secret, { ...req.headers, "x-ct-delivery-id": randomUUID() }, body, now),
    ).toMatchObject({ reason: "signature" });
    expect(
      verify(secret, { ...req.headers, "x-ct-timestamp": String(now - 1) }, body, now),
    ).toMatchObject({ reason: "signature" });
    expect(verify(secret, req.headers, body, now + 301)).toMatchObject({ reason: "timestamp" });
    expect(verify(secret, req.headers, body, now - 301)).toMatchObject({ reason: "timestamp" });
    expect(verify(secret, req.headers, body, now + 300).ok).toBe(true);
  });

  it("refuses missing or malformed headers", async () => {
    const secret = generateSigningSecret();
    const req = await signedRequest([secret], now);
    const body = Buffer.from(req.body, "utf8");
    const without = (name: string) =>
      Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== name));
    expect(verify(secret, without("x-ct-signature"), body, now).ok).toBe(false);
    expect(verify(secret, without("x-ct-delivery-id"), body, now).ok).toBe(false);
    expect(verify(secret, without("x-ct-timestamp"), body, now).ok).toBe(false);
    expect(
      verify(secret, { ...req.headers, "x-ct-signature": "v0=abc, sha256=def" }, body, now).ok,
    ).toBe(false);
  });

  it("matches the backend's computeSignature for the documented string", () => {
    const secret = generateSigningSecret();
    const deliveryId = randomUUID();
    const body = Buffer.from('{"id":"evt_1","type":"webhook.ping"}', "utf8");
    const signature = computeSignature(secret, now, deliveryId, body).toString("hex");
    const headers = {
      "x-ct-timestamp": String(now),
      "x-ct-delivery-id": deliveryId,
      "x-ct-signature": `v1=${signature}`,
    };
    expect(verify(secret, headers, body, now)).toEqual({ ok: true, deliveryId });
  });
});
