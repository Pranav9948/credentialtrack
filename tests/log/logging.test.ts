import { describe, expect, it } from "vitest";
import { ConflictError } from "@/server/errors";
import { captureLogs, logger, serializeError } from "@/server/log/logger";
import { REDACTED, isSecretKey, maskEmail, scrub, scrubString } from "@/server/log/redact";
import { REQUEST_ID_HEADER, requestIdFrom } from "@/server/log/request-id";

/** Realistic secret values (synthetic). */
const SECRETS = {
  accessToken: "eyJraWQiOiJ0ZXN0IiwiYWxnIjoiUlMyNTYifQ.eyJzdWIiOiJhYmMifQ.c2lnbmF0dXJlLXZhbHVl",
  refreshToken: "eyJjdHkiOiJKV1QiLCJlbmMiOiJBMjU2R0NNIn0.cmVmcmVzaA.aXY.Y2lwaGVydGV4dA.dGFn",
  clientSecret: "1q2w3e4r5t6y7u8i9o0pa1s2d3f4g5h6j7k8l9z0x1c2v3b4n5m6",
  sessionSecret: "Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5d2FsZG9mcmVkcGx1Z2g",
  dbPassword: "0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a",
  cookie: "ct_session=eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..aXY.Y2lwaGVy.dGFn",
};

function expectNoSecrets(text: string) {
  for (const value of Object.values(SECRETS)) expect(text).not.toContain(value);
  expect(text).not.toContain("Sup3rS3cret");
  expect(text).not.toContain("priya@example.com");
}

describe("structured JSON logs", () => {
  it("each line is JSON with time, level, service, message and request ID", async () => {
    const { lines } = await captureLogs(() => {
      logger
        .child({ requestId: "req-abc-12345" })
        .info({ route: "/x", status: 200 }, "Request done");
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "info",
      service: "credentialtrack",
      requestId: "req-abc-12345",
      route: "/x",
      status: 200,
      msg: "Request done",
    });
    expect(new Date(lines[0].time as string).toString()).not.toBe("Invalid Date");
  });
});

describe("secrets never appear in captured logs", () => {
  it("removes secrets from fields (by key), nested objects, arrays and headers", async () => {
    const { text, lines } = await captureLogs(() => {
      logger.warn(
        {
          accessToken: SECRETS.accessToken,
          session: { refreshToken: SECRETS.refreshToken, user: { email: "priya@example.com" } },
          config: {
            COGNITO_CLIENT_SECRET: SECRETS.clientSecret,
            SESSION_SECRET: SECRETS.sessionSecret,
          },
          headers: { authorization: `Bearer ${SECRETS.accessToken}`, cookie: SECRETS.cookie },
          password: "Sup3rS3cret!",
          items: [{ token: SECRETS.refreshToken }],
        },
        "Something happened",
      );
    });
    expectNoSecrets(text);
    expect(lines[0]).toMatchObject({
      accessToken: REDACTED,
      password: REDACTED,
      session: REDACTED, // the whole "session" object counts as secret
      headers: { authorization: REDACTED, cookie: REDACTED },
    });
  });

  it("removes secrets embedded in message text and unrelated fields (by pattern)", async () => {
    const { text } = await captureLogs(() => {
      logger.error(
        {
          detail: `connect postgres://credentialtrack_owner:${SECRETS.dbPassword}@localhost:5433/credentialtrack`,
          url: `https://app.example/auth/callback?code=abc123def&state=xyz789&next=/x`,
          note: `cookie was ${SECRETS.cookie}; user priya@example.com`,
          blob: SECRETS.clientSecret,
        },
        `token ${SECRETS.accessToken} for priya@example.com`,
      );
    });
    expectNoSecrets(text);
    expect(text).not.toContain("abc123def");
    expect(text).not.toContain("xyz789");
    expect(text).toContain("p***@example.com"); // masked, not removed
    expect(text).toContain("next=/x"); // harmless parameters survive
  });

  it("logs database errors by code only - never SQL or query parameters", async () => {
    const dbError = Object.assign(
      new Error(
        `Failed query: update "users" set "email" = $1 where "cognito_sub" = $2\nparams: priya@example.com,${SECRETS.sessionSecret}`,
      ),
      {
        name: "DrizzleQueryError",
        cause: Object.assign(new Error("duplicate key value violates unique constraint"), {
          code: "23505",
          constraint: "users_cognito_sub_key",
          detail: "Key (cognito_sub)=(sub-123) already exists.",
        }),
      },
    );
    const { text, lines } = await captureLogs(() =>
      logger.error({ err: dbError }, "Update failed"),
    );
    expect(lines[0].err).toEqual({
      type: "DrizzleQueryError",
      dbCode: "23505",
      constraint: "users_cognito_sub_key",
    });
    expect(text).not.toContain("Failed query");
    expect(text).not.toContain('update \\"users\\"');
    expect(text).not.toContain("sub-123");
    expectNoSecrets(text);
  });

  it("logs ordinary errors with a scrubbed message and short stack", async () => {
    const err = new Error(`boom with ${SECRETS.accessToken}`);
    const { lines, text } = await captureLogs(() => logger.error({ err }, "Unexpected"));
    expect(lines[0].err).toMatchObject({ type: "Error", message: `boom with ${REDACTED}` });
    expect(String((lines[0].err as { stack?: string }).stack)).toContain("logging.test.ts");
    expectNoSecrets(text);
  });

  it("logs AppErrors with their code and safe message", () => {
    expect(serializeError(new ConflictError("That already exists."))).toEqual({
      type: "ConflictError",
      code: "CONFLICT",
      message: "That already exists.",
    });
  });

  it("does not redact harmless identifiers", () => {
    expect(scrub({ requestId: "req-1", sessionId: "s-1", userId: "u-1", status: 200 })).toEqual({
      requestId: "req-1",
      sessionId: "s-1",
      userId: "u-1",
      status: 200,
    });
  });
});

describe("redaction building blocks", () => {
  it.each([
    "password",
    "accessToken",
    "refresh_token",
    "id_token",
    "clientSecret",
    "SESSION_SECRET",
    "cookie",
    "set-cookie",
    "authorization",
    "apiKey",
    "codeVerifier",
    "nonce",
    "state",
  ])("treats %s as secret", (key) => expect(isSecretKey(key)).toBe(true));

  it.each(["email", "status", "code", "requestId", "orgId", "role"])(
    "does not treat %s as secret",
    (key) => expect(isSecretKey(key)).toBe(false),
  );

  it("masks emails", () => {
    expect(maskEmail("priya@example.com")).toBe("p***@example.com");
    expect(scrub({ email: "sam@acme.example" })).toEqual({ email: "s***@acme.example" });
  });

  it("keeps UUIDs, short values and file paths", () => {
    const uuid = "7c4be3d0-1a6d-4711-a727-3ea786e26c28";
    expect(scrubString(uuid)).toBe(uuid);
    expect(scrubString("D:/credentialTrack/src/server/orgs/members.ts:120")).toContain(
      "members.ts:120",
    );
  });

  it("handles circular objects", () => {
    const a: Record<string, unknown> = { name: "a" };
    a.self = a;
    expect(scrub(a)).toEqual({ name: "a", self: "[Circular]" });
  });
});

describe("request IDs", () => {
  const headers = (value?: string) => new Headers(value ? { [REQUEST_ID_HEADER]: value } : {});

  it("reuses a safe incoming ID", () => {
    expect(requestIdFrom(headers("alb-1-5f2a9c3e"))).toBe("alb-1-5f2a9c3e");
  });

  it.each(["", "short", "has spaces in it", "x".repeat(200), "<script>alert(1)</script>"])(
    "replaces an unsafe incoming ID (%j) with a new UUID",
    (value) => {
      const id = requestIdFrom(headers(value || undefined));
      expect(id).not.toBe(value);
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    },
  );
});

describe("Stage 13.2: integration secrets are redacted", () => {
  const signingSecret = "whsec_" + "Ab3_".repeat(10) + "xyz";

  it("signing secrets are removed from text, even short ones", () => {
    expect(scrubString(`secret ${signingSecret} here`)).toBe(`secret ${REDACTED} here`);
    expect(scrubString("whsec_shortish1")).toBe(REDACTED);
  });

  it("signature headers and KMS envelope fields are secret keys", () => {
    for (const key of [
      "x-ct-signature",
      "signature",
      "ciphertext",
      "encryptedDataKey",
      "encrypted_data_key",
      "plaintext",
      "clientSecret",
    ]) {
      expect(isSecretKey(key)).toBe(true);
    }
    // Identifiers stay visible (they are needed to investigate).
    for (const key of ["integrationId", "taskId", "secretId", "apiClientId", "version"]) {
      expect(isSecretKey(key)).toBe(key === "secretId");
    }
  });

  it("a log line with integration secrets keeps none of them", async () => {
    const { text } = await captureLogs(() =>
      logger.info(
        {
          integrationId: "00000000-0000-4000-8000-000000000001",
          headers: { "x-ct-signature": "t=1,v1=abc" },
          sealed: { ciphertext: "AAAA", encryptedDataKey: "BBBB" },
          note: `got ${signingSecret}`,
        },
        `issued ${signingSecret}`,
      ),
    );
    expect(text).not.toContain(signingSecret);
    expect(text).not.toContain("t=1,v1=abc");
    expect(text).not.toContain("AAAA");
    expect(text).not.toContain("BBBB");
    expect(text).toContain("00000000-0000-4000-8000-000000000001");
  });
});
