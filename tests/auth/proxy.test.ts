import { beforeEach, describe, expect, it, vi } from "vitest";
import { config, proxy } from "@/proxy";
import { SESSION_COOKIE } from "@/server/auth/cookies";
import { refreshSession } from "@/server/auth/refresh";
import { readSession, sealSession } from "@/server/auth/session";
import { makeJar, makeRequest, makeSession, now, sessionCookie, setCookies } from "../helpers";

vi.mock("@/server/auth/refresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/refresh")>()),
  refreshSession: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(refreshSession).mockReset();
});

const isPassThrough = (res: Response) => res.headers.get("x-middleware-next") === "1";

describe("proxy (door guard)", () => {
  it("protects /dashboard, /profile, /orgs, /org/* and /admin", () => {
    expect(config.matcher).toEqual([
      "/dashboard/:path*",
      "/profile/:path*",
      "/orgs/:path*",
      "/org/:path*",
      "/admin/:path*",
    ]);
  });

  it.each(["/orgs", "/orgs/new", "/org/northwind/dashboard", "/admin", "/admin/orgs/x"])(
    "redirects signed-out users from %s to sign in",
    async (path) => {
      const res = await proxy(makeRequest(path));
      expect(res.status).toBe(307);
      expect(new URL(res.headers.get("location")!).searchParams.get("returnTo")).toBe(path);
    },
  );

  it("redirects signed-out users to sign in, remembering the page", async () => {
    const res = await proxy(makeRequest("/dashboard?tab=hours"));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.pathname).toBe("/auth/login");
    expect(location.searchParams.get("returnTo")).toBe("/dashboard?tab=hours");
    expect(isPassThrough(res)).toBe(false);
  });

  it("rejects and deletes a tampered session cookie", async () => {
    const res = await proxy(
      makeRequest("/profile", { cookies: { [SESSION_COOKIE]: "forged.value" } }),
    );
    expect(res.status).toBe(307);
    expect(setCookies(res)[SESSION_COOKIE].raw).toMatch(/Max-Age=0/);
  });

  it("rejects an expired session", async () => {
    const cookies = { [SESSION_COOKIE]: await sealSession(makeSession({ expiresAt: now() - 1 })) };
    const res = await proxy(makeRequest("/dashboard", { cookies }));
    expect(res.status).toBe(307);
  });

  it("lets a valid session through without calling Cognito", async () => {
    const res = await proxy(makeRequest("/dashboard", { cookies: await sessionCookie() }));
    expect(isPassThrough(res)).toBe(true);
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it("silently renews an expiring access token and updates the cookie", async () => {
    const old = makeSession({ accessTokenExpiresAt: now() + 10 });
    vi.mocked(refreshSession).mockResolvedValue({
      ...old,
      accessToken: "renewed-token",
      accessTokenExpiresAt: now() + 3600,
    });

    const res = await proxy(makeRequest("/dashboard", { cookies: await sessionCookie(old) }));

    expect(refreshSession).toHaveBeenCalledOnce();
    expect(isPassThrough(res)).toBe(true);
    const updated = setCookies(res)[SESSION_COOKIE];
    expect(updated.raw).toMatch(/HttpOnly/i);
    const session = await readSession(makeJar({ [SESSION_COOKIE]: updated.value }));
    expect(session?.accessToken).toBe("renewed-token");
    // The page rendered in this same request also receives the renewed cookie.
    expect(res.headers.get("x-middleware-request-cookie") ?? "").toContain(SESSION_COOKIE);
  });

  it("signs the user out when renewal is refused (revoked/expired/disabled)", async () => {
    vi.mocked(refreshSession).mockResolvedValue(null);
    const old = makeSession({ accessTokenExpiresAt: now() - 1 });
    const res = await proxy(makeRequest("/profile", { cookies: await sessionCookie(old) }));
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).searchParams.get("returnTo")).toBe("/profile");
    expect(setCookies(res)[SESSION_COOKIE].raw).toMatch(/Max-Age=0/);
  });
});
