import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseEvent, verifierFor } from "@/server/integrations/webhooks/registry";
import {
  MAX_SIGNATURES,
  TIMESTAMP_TOLERANCE_SECONDS,
  computeSignature,
  matchSignature,
  readSignedHeaders,
  signWebhook,
} from "@/server/integrations/webhooks/signature";

/** Stage 13.3: signature scheme generic_hmac_v1 and the strict event schemas. */
const SECRET = "whsec_" + "A".repeat(43);
const OTHER = "whsec_" + "B".repeat(43);
const NOW = 1_800_000_000;
const BODY = Buffer.from('{"type":"ping","data":{}}');
const headersOf = (record: Record<string, string>) => new Headers(record);
const verify = (headers: Headers, body = BODY, secrets = [SECRET], now = NOW) =>
  verifierFor("generic_hmac_v1").verify({
    headers,
    rawBody: body,
    nowSeconds: now,
    secrets: secrets.map((s, i) => ({ key: `k${i}`, secret: Buffer.from(s) })),
  });

describe("generic_hmac_v1 signatures", () => {
  it("a correctly signed delivery verifies and names the matching secret", () => {
    const result = verify(headersOf(signWebhook(SECRET, "dlv-1", BODY, NOW)), BODY, [
      OTHER,
      SECRET,
    ]);
    expect(result).toEqual({ ok: true, key: "k1", deliveryId: "dlv-1", timestamp: NOW });
  });

  it("the signed bytes are '{timestamp}.{deliveryId}.' + raw body", () => {
    const expected = computeSignature(SECRET, NOW, "d", BODY).toString("hex");
    const manual = createHmac("sha256", SECRET).update(`${NOW}.d.${BODY.toString()}`).digest("hex");
    expect(expected).toBe(manual);
  });

  it.each([
    ["wrong secret", () => verify(headersOf(signWebhook(OTHER, "d", BODY, NOW)))],
    [
      "body changed by one byte",
      () =>
        verify(
          headersOf(signWebhook(SECRET, "d", BODY, NOW)),
          Buffer.from('{"type":"ping","data":{ }}'),
        ),
    ],
    [
      "delivery id changed",
      () => {
        const h = signWebhook(SECRET, "d1", BODY, NOW);
        return verify(headersOf({ ...h, "x-ct-delivery-id": "d2" }));
      },
    ],
    [
      "timestamp changed (inside the window)",
      () => {
        const h = signWebhook(SECRET, "d", BODY, NOW);
        return verify(headersOf({ ...h, "x-ct-timestamp": String(NOW + 1) }));
      },
    ],
    ["no secrets at all", () => verify(headersOf(signWebhook(SECRET, "d", BODY, NOW)), BODY, [])],
  ])("refuses: %s", (_label, run) => {
    expect(run()).toEqual({ ok: false, problem: "no_match" });
  });

  it("accepts any one of several signature values (sender-side rotation)", () => {
    const good = computeSignature(SECRET, NOW, "d", BODY).toString("hex");
    const bad = computeSignature(OTHER, NOW, "d", BODY).toString("hex");
    const h = signWebhook(SECRET, "d", BODY, NOW);
    expect(verify(headersOf({ ...h, "x-ct-signature": `v1=${bad}, v1=${good}` })).ok).toBe(true);
  });

  it("timestamp window: exactly 300 s either way is accepted, 301 s is not", () => {
    for (const offset of [-TIMESTAMP_TOLERANCE_SECONDS, TIMESTAMP_TOLERANCE_SECONDS]) {
      const h = headersOf(signWebhook(SECRET, "d", BODY, NOW + offset));
      expect(verify(h).ok).toBe(true);
    }
    for (const offset of [-301, 301, -86_400]) {
      const h = headersOf(signWebhook(SECRET, "d", BODY, NOW + offset));
      expect(verify(h)).toEqual({ ok: false, problem: "stale_timestamp" });
    }
  });

  it.each([
    [{}, "missing_headers"],
    [{ "x-ct-timestamp": "abc" }, "bad_timestamp"],
    [{ "x-ct-timestamp": "-5" }, "bad_timestamp"],
    [{ "x-ct-timestamp": "1.5" }, "bad_timestamp"],
    [{ "x-ct-delivery-id": "has space" }, "bad_delivery_id"],
    [{ "x-ct-delivery-id": "x".repeat(101) }, "bad_delivery_id"],
    [{ "x-ct-delivery-id": "" }, "bad_delivery_id"],
    [{ "x-ct-signature": "sha256=abc" }, "bad_signature"],
    [{ "x-ct-signature": "v1=" + "a".repeat(63) }, "bad_signature"],
    [{ "x-ct-signature": "v1=" + "A".repeat(64) }, "bad_signature"],
    [{ "x-ct-signature": "" }, "bad_signature"],
    [
      {
        "x-ct-signature": Array(MAX_SIGNATURES + 1)
          .fill("v1=" + "a".repeat(64))
          .join(","),
      },
      "bad_signature",
    ],
  ] as const)("malformed headers %j -> %s", (override, problem) => {
    const base = signWebhook(SECRET, "d", BODY, NOW);
    const merged: Record<string, string> = { ...base, ...override };
    if (Object.keys(override).length === 0) {
      delete merged["x-ct-signature"];
    }
    expect(readSignedHeaders(headersOf(merged), NOW)).toEqual({ ok: false, problem });
  });

  it("matchSignature compares every secret (returns the first match only)", () => {
    const parsed = readSignedHeaders(headersOf(signWebhook(SECRET, "d", BODY, NOW)), NOW);
    if (!parsed.ok) throw new Error("parse");
    const secrets = [SECRET, SECRET].map((s, i) => ({ key: i, secret: Buffer.from(s) }));
    expect(matchSignature(secrets, parsed.value, BODY)).toBe(0);
  });
});

describe("strict event schemas", () => {
  const ALL = ["ping", "enrollment.requested"];
  const uuid = "6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30";
  const enroll = (data: Record<string, unknown>) => ({ type: "enrollment.requested", data });

  it("accepts the catalogue events", () => {
    expect(parseEvent("generic_hmac_v1", { type: "ping", data: {} }, ALL)).toEqual({
      ok: true,
      eventType: "ping",
      payload: {},
    });
    const ok = parseEvent(
      "generic_hmac_v1",
      enroll({ cohortId: uuid, learnerId: uuid, externalReference: "hr-req-20491" }),
      ALL,
    );
    // The payload is the complete data object without the envelope.
    expect(ok).toEqual({
      ok: true,
      eventType: "enrollment.requested",
      payload: { cohortId: uuid, learnerId: uuid, externalReference: "hr-req-20491" },
    });
  });

  it("ids may be sent in capitals and are passed on in lower case; other text is unchanged", () => {
    const result = parseEvent(
      "generic_hmac_v1",
      enroll({ cohortId: uuid.toUpperCase(), learnerId: uuid, externalReference: "HR-Req-1" }),
      ALL,
    );
    expect(result).toMatchObject({
      payload: { cohortId: uuid, learnerId: uuid, externalReference: "HR-Req-1" },
    });
  });

  it.each([
    ["not an object", "hello", "invalid", ["(root)"]],
    ["no type", { data: {} }, "invalid", ["type"]],
    ["unknown type", { type: "user.deleted", data: {} }, "unknown_type", ["type"]],
    [
      "extra top-level field",
      { type: "ping", data: {}, organizationId: uuid },
      "invalid",
      ["(root)"],
    ],
    ["extra data field", { type: "ping", data: { note: "x" } }, "invalid", ["data"]],
    [
      "personal data",
      enroll({ cohortId: uuid, learnerId: uuid, email: "a@b.example" }),
      "invalid",
      ["data"],
    ],
    ["bad uuid", enroll({ cohortId: "nope", learnerId: uuid }), "invalid", ["data.cohortId"]],
    ["missing learner", enroll({ cohortId: uuid }), "invalid", ["data.learnerId"]],
    [
      "externalReference with spaces",
      enroll({ cohortId: uuid, learnerId: uuid, externalReference: "Jane Doe" }),
      "invalid",
      ["data.externalReference"],
    ],
  ] as const)("refuses %s (field paths only)", (_label, body, problem, fields) => {
    expect(parseEvent("generic_hmac_v1", body, ALL)).toEqual({ ok: false, problem, fields });
  });

  it("refuses an event type the integration does not allow", () => {
    expect(
      parseEvent("generic_hmac_v1", { type: "ping", data: {} }, ["enrollment.requested"]),
    ).toEqual({
      ok: false,
      problem: "not_allowed",
      fields: ["type"],
    });
  });

  it("never echoes values in the field list", () => {
    const result = parseEvent(
      "generic_hmac_v1",
      enroll({ cohortId: "patient-123-secret", learnerId: uuid }),
      ALL,
    );
    expect(JSON.stringify(result)).not.toContain("patient-123-secret");
  });
});
