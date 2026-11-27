import { describe, expect, it } from "vitest";
import { SESSION_COOKIE } from "@/server/auth/cookies";
import {
  SESSION_MAX_AGE_SECONDS,
  clearSession,
  isExpired,
  needsRefresh,
  readSession,
  sealSession,
  sessionFromTokens,
  writeSession,
} from "@/server/auth/session";
import { TEST_USER, fakeTokens, makeJar, makeSession, now } from "../helpers";

describe("sessionFromTokens", () => {
  it("builds a session from a sign-in token response", () => {
    const s = sessionFromTokens(fakeTokens({ refreshToken: "rt-1" }));
    expect(s.user).toEqual(TEST_USER);
    expect(s.accessToken).toBe("new-access-token");
    expect(s.refreshToken).toBe("rt-1");
    expect(s.accessTokenExpiresAt).toBeGreaterThanOrEqual(now() + 3599);
    expect(s.expiresAt).toBeGreaterThanOrEqual(now() + SESSION_MAX_AGE_SECONDS - 1);
  });

  it("on refresh keeps the refresh token and original session expiry", () => {
    const previous = makeSession({ refreshToken: "rt-old", expiresAt: now() + 1000 });
    const s = sessionFromTokens(fakeTokens({ accessToken: "at-new" }), previous);
    expect(s.accessToken).toBe("at-new");
    expect(s.refreshToken).toBe("rt-old");
    expect(s.expiresAt).toBe(previous.expiresAt);
  });

  it("on refresh without an ID token keeps the previous user", () => {
    const previous = makeSession();
    const s = sessionFromTokens(fakeTokens({ claims: undefined }), previous);
    expect(s.user).toEqual(previous.user);
  });

  it("rejects a refresh that belongs to a different user", () => {
    const previous = makeSession();
    const other = fakeTokens({ claims: { sub: "someone-else", email: "x@example.com" } });
    expect(() => sessionFromTokens(other, previous)).toThrow(/subject changed/);
  });

  it("rejects a sign-in response without a refresh token", () => {
    expect(() => sessionFromTokens(fakeTokens())).toThrow(/refresh token/);
  });
});

describe("expiry checks", () => {
  it("detects an expired session", () => {
    expect(isExpired(makeSession({ expiresAt: now() - 1 }))).toBe(true);
    expect(isExpired(makeSession())).toBe(false);
  });

  it("refreshes when the access token has under a minute left", () => {
    expect(needsRefresh(makeSession({ accessTokenExpiresAt: now() + 30 }))).toBe(true);
    expect(needsRefresh(makeSession({ accessTokenExpiresAt: now() + 3600 }))).toBe(false);
  });
});

describe("session cookie", () => {
  it("writes and reads back a session", async () => {
    const jar = makeJar();
    const session = makeSession();
    await writeSession(jar, jar, session);
    expect(await readSession(jar)).toMatchObject({
      user: TEST_USER,
      refreshToken: "synthetic-refresh-token",
    });
  });

  it("sets max-age to the remaining session time", async () => {
    const jar = makeJar();
    await writeSession(jar, jar, makeSession({ expiresAt: now() + 500 }));
    const write = jar.writes.find((w) => w.name === SESSION_COOKIE)!;
    expect(write.options.maxAge).toBeGreaterThan(490);
    expect(write.options.maxAge).toBeLessThanOrEqual(500);
  });

  it("handles realistic (large) Cognito tokens by chunking", async () => {
    const jar = makeJar();
    const session = makeSession({ accessToken: "a".repeat(1200), refreshToken: "r".repeat(1800) });
    await writeSession(jar, jar, session);
    expect(jar.getAll().every((c) => c.value.length < 4000)).toBe(true);
    expect((await readSession(jar))?.refreshToken).toBe("r".repeat(1800));
  });

  it("does not expose tokens in the cookie value", async () => {
    const value = await sealSession(makeSession());
    expect(value).not.toContain("synthetic-refresh-token");
    expect(value).not.toContain(TEST_USER.email);
  });

  it("returns null for a tampered cookie", async () => {
    const value = await sealSession(makeSession());
    const jar = makeJar({ [SESSION_COOKIE]: value.slice(0, -4) + "AAAA" });
    expect(await readSession(jar)).toBeNull();
  });

  it("returns null for an expired session", async () => {
    const value = await sealSession(makeSession({ expiresAt: now() - 5 }));
    expect(await readSession(makeJar({ [SESSION_COOKIE]: value }))).toBeNull();
  });

  it("returns null when there is no cookie", async () => {
    expect(await readSession(makeJar())).toBeNull();
  });

  it("clears the cookie", async () => {
    const jar = makeJar();
    await writeSession(jar, jar, makeSession());
    clearSession(jar, jar);
    expect(jar.getAll()).toEqual([]);
  });
});
