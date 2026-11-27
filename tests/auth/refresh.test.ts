import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeTokens, makeSession, now } from "../helpers";
import { fakeConfiguration } from "./oidc-mock";

vi.mock("openid-client", async (importOriginal) =>
  (await import("./oidc-mock")).mockOpenIdClient(importOriginal),
);

async function load() {
  const oidc = await import("openid-client");
  vi.mocked(oidc.discovery).mockResolvedValue(fakeConfiguration(oidc));
  const mod = await import("@/server/auth/refresh");
  return { oidc, ...mod };
}

beforeEach(() => {
  vi.resetModules();
});

describe("refreshSession (silent renewal)", () => {
  it("swaps the refresh token for a new access token, keeping user and session expiry", async () => {
    const { oidc, refreshSession } = await load();
    vi.mocked(oidc.refreshTokenGrant).mockResolvedValue(
      fakeTokens({ accessToken: "renewed", expiresIn: 3600 }),
    );
    const old = makeSession({ accessTokenExpiresAt: now() - 5 });

    const renewed = await refreshSession(old);

    expect(vi.mocked(oidc.refreshTokenGrant).mock.calls[0][1]).toBe("synthetic-refresh-token");
    expect(renewed?.accessToken).toBe("renewed");
    expect(renewed?.accessTokenExpiresAt).toBeGreaterThan(now() + 3500);
    expect(renewed?.refreshToken).toBe(old.refreshToken);
    expect(renewed?.expiresAt).toBe(old.expiresAt);
    expect(renewed?.user).toEqual(old.user);
  });

  it("returns null when Cognito refuses (revoked/expired token, disabled user)", async () => {
    const { oidc, refreshSession } = await load();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(oidc.refreshTokenGrant).mockRejectedValue(new Error("invalid_grant"));

    expect(await refreshSession(makeSession())).toBeNull();
    // Logs the error type, never the refresh token.
    expect(warn.mock.calls.flat().join(" ")).not.toContain("synthetic-refresh-token");
  });

  it("returns null if the renewed token belongs to another user", async () => {
    const { oidc, refreshSession } = await load();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(oidc.refreshTokenGrant).mockResolvedValue(
      fakeTokens({ claims: { sub: "someone-else", email: "x@example.com" } }),
    );
    expect(await refreshSession(makeSession())).toBeNull();
  });

  it("returns null when Cognito is unreachable", async () => {
    const { oidc, refreshSession } = await load();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(oidc.discovery).mockRejectedValue(new Error("network down"));
    expect(await refreshSession(makeSession())).toBeNull();
  });
});

describe("errorName", () => {
  it("summarises errors without response bodies", async () => {
    const { errorName } = await load();
    expect(errorName(new TypeError("boom"))).toBe("TypeError: boom");
    expect(errorName("weird")).toBe("UnknownError");
    expect(errorName(new Error("x".repeat(500))).length).toBeLessThan(140);
  });
});
