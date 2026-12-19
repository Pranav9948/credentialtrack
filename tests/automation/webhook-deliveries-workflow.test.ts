import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DELIVERY_TIMEOUT_MS,
  signDelivery,
  type SignedDelivery,
} from "@/server/automation/deliveries";
import { DELIVERY_ERROR_CODES } from "@/server/automation/service";
import type { ClaimedDelivery } from "@/server/automation/store";
import { generateSigningSecret, sealOutgoingSigningSecret } from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import {
  codeOf,
  evaluate,
  httpHeaders,
  loadWorkflow,
  next,
  nodeNamed,
  render,
  runCode,
} from "./n8n-workflow";

/**
 * Stage 15.9: outgoing webhook deliveries (design 4.3). n8n claims ONE delivery, sends the request
 * exactly as the backend built and signed it, and reports the status code or an error code with
 * the claim token. Retries, backoff, dead letters and endpoint health stay in the database
 * (0060 app.automation_record_delivery_result); the workflow never retries a send.
 * The claim answers here come from the REAL signer (signDelivery), so a contract change fails.
 */
const wf = loadWorkflow("webhook-deliveries.json");
const START = "Start: this run";
const CLAIM = "POST /automation/v1/webhook-deliveries/claim";
const CHECK = "Check the claim";
const SEND = "POST to the receiving endpoint";
const RESULT = "Result of the send";
const REPORT = "POST /automation/v1/webhook-deliveries/{deliveryId}/result";
const CHECK_RESULT = "Check the result";
const MORE = "More to do?";
const API = "http://host.docker.internal:4010/automation/v1";

const kms = new FakeKms("webhook-deliveries-workflow-test-kms-key-0123");

async function signed(overrides: Partial<ClaimedDelivery> = {}): Promise<SignedDelivery> {
  const organizationId = randomUUID();
  const endpointId = randomUUID();
  const secretId = randomUUID();
  const sealed = await sealOutgoingSigningSecret(
    kms,
    { organizationId, endpointId, secretId },
    generateSigningSecret(),
  );
  const delivery: ClaimedDelivery = {
    deliveryId: randomUUID(),
    claimToken: randomUUID(),
    attempt: 2,
    organizationId,
    endpointId,
    url: "https://hooks.receiver-test.com/ct?x=1",
    eventId: randomUUID(),
    eventType: "certificate.expiring",
    occurredAt: new Date("2026-12-19T06:00:00.000Z"),
    data: { certificateId: randomUUID(), learnerId: randomUUID(), note: "é ü" },
    ...overrides,
  };
  return signDelivery(delivery, [{ secretId, version: 1, ...sealed }], kms, 1_797_500_000);
}

/** The claim answer as the API sends it (JSON over HTTP). */
const claimAnswer = (deliveries: SignedDelivery[]) =>
  JSON.parse(JSON.stringify({ deliveries })) as { deliveries: Record<string, unknown>[] };

const checked = (d: SignedDelivery, startedAt = Date.now() - 250) => ({
  deliveryId: d.deliveryId,
  claimToken: d.claimToken,
  url: d.url,
  headers: d.headers,
  body: d.body,
  startedAt,
});

describe("outgoing webhook deliveries workflow: shape", () => {
  it("is inactive, runs every minute or by hand, and stores no run data at all", () => {
    expect(wf).toMatchObject({ id: "ctWebhookSend001", active: false });
    expect(wf.settings).toMatchObject({
      timezone: "UTC",
      saveDataSuccessExecution: "none",
      saveDataErrorExecution: "none",
      saveManualExecutions: false,
      errorWorkflow: "ctErrorReport001",
    });
    expect(nodeNamed(wf, "Every minute").parameters).toEqual({
      rule: { interval: [{ field: "minutes", minutesInterval: 1 }] },
    });
  });

  it("claim -> check -> send -> result -> report -> check -> next claim; nothing else", () => {
    expect(next(wf, "Run by hand")).toEqual([[START]]);
    expect(next(wf, "Every minute")).toEqual([[START]]);
    expect(next(wf, START)).toEqual([[CLAIM]]);
    expect(next(wf, CLAIM)).toEqual([[CHECK]]);
    expect(next(wf, CHECK)).toEqual([[SEND]]);
    // Both outputs of the send (an answer, or a network error) become a result.
    expect(next(wf, SEND)).toEqual([[RESULT], [RESULT]]);
    expect(next(wf, RESULT)).toEqual([[REPORT]]);
    expect(next(wf, REPORT)).toEqual([[CHECK_RESULT], [CHECK_RESULT]]);
    expect(next(wf, CHECK_RESULT)).toEqual([[MORE]]);
    expect(next(wf, MORE)).toEqual([[CLAIM], []]);
    expect(wf.nodes).toHaveLength(10);
  });

  it("claims one delivery at a time with OAuth2; a retried claim is safe (leases)", () => {
    const claim = nodeNamed(wf, CLAIM);
    expect(claim).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
    expect(claim.parameters).toMatchObject({
      url: `${API}/webhook-deliveries/claim`,
      authentication: "genericCredentialType",
      genericAuthType: "oAuth2Api",
    });
    expect(JSON.parse(String(claim.parameters.jsonBody))).toEqual({ limit: 1 });
    // The claim route has no Idempotency-Key: an unanswered claim's lease runs out (5 min).
    expect(httpHeaders(claim)).toEqual([]);
  });

  it("the send uses the backend's timeout and never retries; the report retries safely", () => {
    const send = nodeNamed(wf, SEND);
    expect((send.parameters.options as { timeout: number }).timeout).toBe(DELIVERY_TIMEOUT_MS);
    expect(send.retryOnFail).toBe(false);
    const report = nodeNamed(wf, REPORT);
    expect(report).toMatchObject({
      retryOnFail: true,
      maxTries: 3,
      waitBetweenTries: 5000,
      onError: "continueErrorOutput",
    });
    expect(report.parameters).toMatchObject({
      url: `=${API}/webhook-deliveries/{{ $json.deliveryId }}/result`,
      authentication: "genericCredentialType",
      genericAuthType: "oAuth2Api",
    });
  });
});

describe("outgoing webhook deliveries workflow: the claim", () => {
  it("no delivery due: the run ends (no items)", () => {
    expect(runCode(codeOf(wf, CHECK), { json: { deliveries: [] } })).toEqual([]);
  });

  it("passes on exactly what the backend signed: url, headers and the body bytes", async () => {
    const d = await signed();
    const before = Date.now();
    const [out] = runCode(codeOf(wf, CHECK), { json: claimAnswer([d]) });
    expect(out.json).toEqual({ ...checked(d), startedAt: expect.any(Number) });
    expect(out.json.startedAt).toBeGreaterThanOrEqual(before);
    // The send node's expressions give the same headers and the same body string.
    const send = nodeNamed(wf, SEND);
    expect(JSON.parse(String(evaluate(String(send.parameters.jsonHeaders), out.json)))).toEqual(
      d.headers,
    );
    expect(evaluate(String(send.parameters.body), out.json)).toBe(d.body);
    expect(evaluate(String(send.parameters.url), out.json)).toBe(d.url);
    // The attempt number is not needed after the check.
    expect(out.json).not.toHaveProperty("attempt");
  });

  it("a rotation's two signatures go through unchanged", async () => {
    const organizationId = randomUUID();
    const endpointId = randomUUID();
    const keys = await Promise.all(
      [1, 2].map(async (version) => {
        const secretId = randomUUID();
        const s = await sealOutgoingSigningSecret(
          kms,
          { organizationId, endpointId, secretId },
          generateSigningSecret(),
        );
        return { secretId, version, ...s };
      }),
    );
    const delivery: ClaimedDelivery = {
      deliveryId: randomUUID(),
      claimToken: randomUUID(),
      attempt: 1,
      organizationId,
      endpointId,
      url: "https://hooks.receiver-test.com/ct",
      eventId: randomUUID(),
      eventType: "webhook.ping",
      occurredAt: new Date("2026-12-19T06:00:00.000Z"),
      data: { endpointId },
    };
    const d = await signDelivery(delivery, keys, kms, 1_797_500_000);
    const [out] = runCode(codeOf(wf, CHECK), { json: claimAnswer([d]) });
    const headers = out.json.headers as Record<string, string>;
    expect(headers["x-ct-signature"].split(",")).toHaveLength(2);
    expect(headers).toEqual(d.headers);
  });

  const broken: [string, (d: Record<string, unknown>) => unknown][] = [
    ["more than one delivery", (d) => ({ deliveries: [d, d] })],
    ["no deliveries list", () => ({ error: { code: "unavailable" } })],
    [
      "a plain http url",
      (d) => ({ deliveries: [{ ...d, url: "http://hooks.receiver-test.com/x" }] }),
    ],
    [
      "credentials in the url",
      (d) => ({ deliveries: [{ ...d, url: "https://u:p@hooks.receiver-test.com/x" }] }),
    ],
    ["a broken url", (d) => ({ deliveries: [{ ...d, url: "https://" }] })],
    ["another method", (d) => ({ deliveries: [{ ...d, method: "PUT" }] })],
    ["another timeout", (d) => ({ deliveries: [{ ...d, timeoutMs: 60000 }] })],
    ["a missing claim token", (d) => ({ deliveries: [{ ...d, claimToken: undefined }] })],
    ["a body that is not a string", (d) => ({ deliveries: [{ ...d, body: { a: 1 } }] })],
    [
      "an extra header",
      (d) => ({
        deliveries: [{ ...d, headers: { ...(d.headers as object), authorization: "x" } }],
      }),
    ],
    [
      "a delivery id header of another delivery",
      (d) => ({
        deliveries: [
          { ...d, headers: { ...(d.headers as object), "x-ct-delivery-id": randomUUID() } },
        ],
      }),
    ],
  ];
  it.each(broken)("refuses %s (the lease runs out; the backend retries)", async (_, change) => {
    const d = claimAnswer([await signed()]).deliveries[0];
    expect(() => runCode(codeOf(wf, CHECK), { json: change(d) })).toThrow("unexpected_answer");
  });
});

describe("outgoing webhook deliveries workflow: the result", () => {
  const claimToken = randomUUID();
  const deliveryId = randomUUID();
  const claim = { deliveryId, claimToken, startedAt: Date.now() - 1200 };
  const result = (json: unknown) =>
    runCode(codeOf(wf, RESULT), { json, nodes: { [CHECK]: claim } })[0].json as {
      deliveryId: string;
      result: Record<string, unknown>;
    };

  it.each([200, 204, 299, 302, 410, 429, 500, 503])(
    "an answer with status %i is reported as that status (the backend decides)",
    (statusCode) => {
      const out = result({
        statusCode,
        statusMessage: "x",
        headers: { "set-cookie": "s=1", location: "https://elsewhere.example.com" },
        data: '{"email":"someone@example.com","name":"A Person"}',
      });
      expect(out.deliveryId).toBe(deliveryId);
      expect(out.result).toEqual({
        claimToken,
        httpStatus: statusCode,
        durationMs: expect.any(Number),
      });
      expect(out.result.durationMs).toBeGreaterThanOrEqual(1200);
      // Nothing the receiver answered goes any further.
      expect(JSON.stringify(out)).not.toMatch(/someone|Person|cookie|elsewhere/);
    },
  );

  // The error codes and messages are those n8n 3.6.8 produced in the local probe (axios).
  it.each([
    [{ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND hooks.receiver-test.com" }, "dns_error"],
    [{ code: "EAI_AGAIN", message: "getaddrinfo EAI_AGAIN hooks.receiver-test.com" }, "dns_error"],
    [
      { code: "ECONNREFUSED", message: "connect ECONNREFUSED 203.0.113.9:443" },
      "connection_refused",
    ],
    [{ code: "ECONNABORTED", message: "timeout of 10000ms exceeded" }, "timeout"],
    [{ code: "ETIMEDOUT", message: "connect ETIMEDOUT" }, "timeout"],
    [{ message: "timeout of 10000ms exceeded" }, "timeout"],
    [{ code: "ERR_FR_MAX_BODY_LENGTH_EXCEEDED", message: "too large" }, "response_too_large"],
    [{ code: "CERT_HAS_EXPIRED", message: "certificate has expired" }, "tls_error"],
    [{ code: "DEPTH_ZERO_SELF_SIGNED_CERT", message: "self-signed" }, "tls_error"],
    [{ code: "ERR_TLS_CERT_ALTNAME_INVALID", message: "Hostname/IP does not match" }, "tls_error"],
    [{ code: "EPROTO", message: "wrong version number" }, "tls_error"],
    [{ code: "ECONNRESET", message: "socket hang up" }, "network_error"],
    [{ message: "something else" }, "network_error"],
    [{}, "network_error"],
  ])("a send error %j is reported as %s", (error, code) => {
    const out = result({ url: "https://hooks.receiver-test.com/ct", body: "{}", error });
    expect(out.result).toEqual({ claimToken, errorCode: code, durationMs: expect.any(Number) });
    expect(DELIVERY_ERROR_CODES).toContain(code);
    expect(JSON.stringify(out)).not.toMatch(/receiver-test|203\.0\.113/);
  });

  it("an answer without a usable status is a network error", () => {
    expect(result({ statusCode: 0 }).result).toMatchObject({ errorCode: "network_error" });
    expect(result({}).result).toMatchObject({ errorCode: "network_error" });
  });

  it("the duration stays within what the API accepts (0 .. 600000 ms)", () => {
    const future = runCode(codeOf(wf, RESULT), {
      json: { statusCode: 200 },
      nodes: { [CHECK]: { ...claim, startedAt: Date.now() + 60_000 } },
    })[0].json as { result: { durationMs: number } };
    expect(future.result.durationMs).toBe(0);
    const old = runCode(codeOf(wf, RESULT), {
      json: { statusCode: 200 },
      nodes: { [CHECK]: { ...claim, startedAt: Date.now() - 3_600_000 } },
    })[0].json as { result: { durationMs: number } };
    expect(old.result.durationMs).toBe(600_000);
  });

  it("the report goes to this delivery's result route with exactly the result body", () => {
    const out = result({ statusCode: 204 });
    const report = nodeNamed(wf, REPORT);
    expect(render(String(report.parameters.url), out)).toBe(
      `${API}/webhook-deliveries/${deliveryId}/result`,
    );
    expect(JSON.parse(String(evaluate(String(report.parameters.jsonBody), out)))).toEqual(
      out.result,
    );
  });
});

describe("outgoing webhook deliveries workflow: after the report", () => {
  const check = (json: unknown, runIndex = 0) =>
    runCode(codeOf(wf, CHECK_RESULT), { json, runIndex })[0].json;

  it.each(["succeeded", "failed", "retrying", "dead_lettered"])(
    "%s: recorded; the next claim follows",
    (status) => {
      expect(check({ status, nextAttemptAt: "2026-12-19T12:00:00.000Z" })).toEqual({
        handled: 1,
        outcome: status,
        more: true,
      });
    },
  );

  it("409 claim_lost (taken over, or a retried call already recorded): go on", () => {
    // The shape n8n 3.6.8 gives a 409 answer on the error output (local probe).
    const error = {
      message: '409 - "{\\"error\\":{\\"code\\":\\"claim_lost\\",\\"message\\":\\"x\\"}}"',
      name: "AxiosError",
      code: "ERR_BAD_REQUEST",
      status: 409,
    };
    expect(check({ error })).toEqual({ handled: 1, outcome: "claim_lost", more: true });
  });

  it.each([
    [{ status: 409, message: '409 - "{\\"error\\":{\\"code\\":\\"busy\\"}}"' }],
    [{ status: 400, message: "400 - invalid_request" }],
    [{ status: 503, message: "503 - unavailable" }],
    [{ code: "ECONNREFUSED", message: "connect ECONNREFUSED" }],
  ])("any other failure stops the run (the lease runs out; the backend retries): %j", (error) => {
    expect(() => check({ error })).toThrow("result_not_recorded");
  });

  it("an unknown answer stops the run", () => {
    expect(() => check({ status: "sent" })).toThrow("unexpected_answer");
  });

  it("at most 20 deliveries per run", () => {
    expect(check({ status: "succeeded" }, 18)).toMatchObject({ handled: 19, more: true });
    expect(check({ status: "succeeded" }, 19)).toMatchObject({ handled: 20, more: false });
  });
});
