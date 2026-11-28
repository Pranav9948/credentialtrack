import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const saved = { ...process.env };

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...saved };
});

describe("server environment validation", () => {
  it("accepts the test configuration and derives the region", async () => {
    const { getServerEnv, getCognitoRegion } = await import("@/server/env");
    expect(getServerEnv().COGNITO_CLIENT_ID).toBe("test-client-id");
    expect(getCognitoRegion()).toBe("ap-southeast-2");
  });

  it("rejects a short SESSION_SECRET", async () => {
    process.env.SESSION_SECRET = "too-short";
    const { getServerEnv } = await import("@/server/env");
    expect(() => getServerEnv()).toThrow(/Invalid server environment variables/);
  });

  it("rejects a non-Cognito issuer URL", async () => {
    process.env.COGNITO_ISSUER_URL = "https://evil.example.com/pool";
    const { getServerEnv } = await import("@/server/env");
    expect(() => getServerEnv()).toThrow();
  });

  it("rejects a missing client secret and logs the variable NAME, never secret values", async () => {
    delete process.env.COGNITO_CLIENT_SECRET;
    const { getServerEnv } = await import("@/server/env");
    const { captureLogs } = await import("@/server/log/logger");
    const { lines, text } = await captureLogs(() => {
      expect(() => getServerEnv()).toThrow();
    });
    expect(lines).toEqual([
      expect.objectContaining({ level: "error", msg: "Invalid server environment variables" }),
    ]);
    expect(text).toContain("COGNITO_CLIENT_SECRET");
    expect(text).not.toContain("test-session-secret");
  });

  it("strips a trailing slash from the Cognito domain", async () => {
    process.env.COGNITO_DOMAIN_URL = "https://x.auth.ap-southeast-2.amazoncognito.com/";
    const { getServerEnv } = await import("@/server/env");
    expect(getServerEnv().COGNITO_DOMAIN_URL).toBe(
      "https://x.auth.ap-southeast-2.amazoncognito.com",
    );
  });
});
