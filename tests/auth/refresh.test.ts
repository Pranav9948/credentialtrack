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

  it("returns null when Cognito refuses, and the log line never contains the token", async () => {
    const { oidc, refreshSession } = await load();
    const { captureLogs } = await import("@/server/log/logger");
    // Worst case: the error message itself echoes the (realistic, JWE-shaped) refresh token.
    const refreshToken = "eyJjdHkiOiJKV1QiLCJlbmMiOiJBMjU2R0NNIn0.QmFkVG9rZW4.aXY.Y2lwaGVy.dGFn";
    vi.mocked(oidc.refreshTokenGrant).mockRejectedValue(
      new Error(`invalid_grant for token ${refreshToken} and Bearer abc.def.ghi`),
    );

    const { result, lines, text } = await captureLogs(() =>
      refreshSession(makeSession({ refreshToken })),
    );

    expect(result).toBeNull();
    expect(lines).toEqual([
      expect.objectContaining({
        level: "warn",
        msg: "Session refresh failed",
        err: expect.objectContaining({ type: "Error" }),
      }),
    ]);
    expect(text).not.toContain(refreshToken);
    expect(text).not.toContain("QmFkVG9rZW4"); // no fragment of it either
    expect(text).not.toContain("abc.def.ghi"); // Bearer value removed
    expect(text).toContain("[REDACTED]");
  });

  it("returns null if the renewed token belongs to another user", async () => {
    const { oidc, refreshSession } = await load();
    vi.mocked(oidc.refreshTokenGrant).mockResolvedValue(
      fakeTokens({ claims: { sub: "someone-else", email: "x@example.com" } }),
    );
    expect(await refreshSession(makeSession())).toBeNull();
  });

  it("returns null when Cognito is unreachable", async () => {
    const { oidc, refreshSession } = await load();
    vi.mocked(oidc.discovery).mockRejectedValue(new Error("network down"));
    expect(await refreshSession(makeSession())).toBeNull();
  });
});

describe("oauthErrorCode", () => {
  it("returns only the OAuth error code, never the response body", async () => {
    const { oidc, oauthErrorCode } = await load();
    const err = Object.create(oidc.ResponseBodyError.prototype, {
      error: { value: "invalid_grant" },
    });
    expect(oauthErrorCode(err)).toEqual({ oauthError: "invalid_grant" });
    expect(oauthErrorCode(new Error("x"))).toEqual({});
  });
});
