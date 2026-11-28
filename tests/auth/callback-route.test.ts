import { beforeEach, describe, expect, it, vi } from "vitest";
import { FLOW_COOKIE, SESSION_COOKIE } from "@/server/auth/cookies";
import { writeFlow } from "@/server/auth/flow";
import { readSession } from "@/server/auth/session";
import { TEST_USER, fakeTokens, makeJar, makeRequest, setCookies } from "../helpers";
import { fakeConfiguration } from "./oidc-mock";

vi.mock("openid-client", async (importOriginal) =>
  (await import("./oidc-mock")).mockOpenIdClient(importOriginal),
);
// The real user sync is tested against PostgreSQL in tests/db/user-sync.test.ts.
vi.mock("@/server/users/sync", () => ({ syncUserFromCognito: vi.fn() }));

const DB_USER_ID = "00000000-0000-4000-8000-0000000000ff";

const flow = {
  state: "state-123",
  nonce: "nonce-456",
  codeVerifier: "verifier-789",
  returnTo: "/profile",
};

async function flowCookie() {
  const jar = makeJar();
  await writeFlow(jar, flow);
  return { [FLOW_COOKIE]: jar.get(FLOW_COOKIE)!.value };
}

async function load() {
  const oidc = await import("openid-client");
  vi.mocked(oidc.discovery).mockResolvedValue(fakeConfiguration(oidc));
  const sync = await import("@/server/users/sync");
  vi.mocked(sync.syncUserFromCognito).mockResolvedValue({ id: DB_USER_ID });
  const route = await import("@/app/auth/callback/route");
  return { oidc, sync, GET: route.GET };
}

beforeEach(() => {
  vi.resetModules();
});

describe("GET /auth/callback", () => {
  it("exchanges the code, creates the session and returns to the original page", async () => {
    const { oidc, GET } = await load();
    vi.mocked(oidc.authorizationCodeGrant).mockResolvedValue(
      fakeTokens({ refreshToken: "rt-abc" }),
    );

    const res = await GET(
      makeRequest("/auth/callback?code=code-1&state=state-123", { cookies: await flowCookie() }),
    );

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost:3000/profile");

    // Code exchange used our safety codes and the registered callback URL.
    const [, currentUrl, checks] = vi.mocked(oidc.authorizationCodeGrant).mock.calls[0];
    expect(String(currentUrl)).toBe(
      "http://localhost:3000/auth/callback?code=code-1&state=state-123",
    );
    expect(checks).toEqual({
      pkceCodeVerifier: "verifier-789",
      expectedState: "state-123",
      expectedNonce: "nonce-456",
      idTokenExpected: true,
    });

    // Session cookie: HttpOnly, readable only by us, contains the user.
    const cookies = setCookies(res);
    expect(cookies[SESSION_COOKIE].raw).toMatch(/HttpOnly/i);
    expect(cookies[SESSION_COOKIE].raw).toMatch(/SameSite=lax/i);
    const session = await readSession(makeJar({ [SESSION_COOKIE]: cookies[SESSION_COOKIE].value }));
    expect(session?.user).toEqual({ ...TEST_USER, dbUserId: DB_USER_ID });
    expect(session?.refreshToken).toBe("rt-abc");

    // One-time flow cookie is deleted.
    expect(cookies[FLOW_COOKIE].raw).toMatch(/Max-Age=0/);
  });

  it("syncs the user from the verified ID token claims (matched by sub)", async () => {
    const { oidc, sync, GET } = await load();
    vi.mocked(oidc.authorizationCodeGrant).mockResolvedValue(
      fakeTokens({
        refreshToken: "rt",
        claims: { sub: TEST_USER.sub, email: TEST_USER.email, email_verified: true, name: "N" },
      }),
    );
    await GET(
      makeRequest("/auth/callback?code=c&state=state-123", { cookies: await flowCookie() }),
    );
    expect(sync.syncUserFromCognito).toHaveBeenCalledWith({
      sub: TEST_USER.sub,
      email: TEST_USER.email,
      email_verified: true,
      name: "N",
    });
  });

  it("does not sign the user in if the user sync fails", async () => {
    const { oidc, sync, GET } = await load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(oidc.authorizationCodeGrant).mockResolvedValue(fakeTokens({ refreshToken: "rt" }));
    vi.mocked(sync.syncUserFromCognito).mockRejectedValue(new Error("database down"));

    const res = await GET(
      makeRequest("/auth/callback?code=c&state=state-123", { cookies: await flowCookie() }),
    );
    expect(res.headers.get("location")).toBe("http://localhost:3000/auth/error?reason=failed");
    expect(setCookies(res)[SESSION_COOKIE]).toBeUndefined();
  });

  it("builds the callback URL from the app URL, not the Host header", async () => {
    const { oidc, GET } = await load();
    vi.mocked(oidc.authorizationCodeGrant).mockResolvedValue(fakeTokens({ refreshToken: "rt" }));
    await GET(
      makeRequest("http://evil.example/auth/callback?code=c&state=state-123", {
        cookies: await flowCookie(),
      }),
    );
    const [, currentUrl] = vi.mocked(oidc.authorizationCodeGrant).mock.calls[0];
    expect(new URL(String(currentUrl)).origin).toBe("http://localhost:3000");
  });

  it("refuses to sign in when validation fails (e.g. state or nonce mismatch)", async () => {
    const { oidc, GET } = await load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(oidc.authorizationCodeGrant).mockRejectedValue(new Error("unexpected state"));

    const res = await GET(
      makeRequest("/auth/callback?code=c&state=attacker-state", { cookies: await flowCookie() }),
    );
    expect(res.headers.get("location")).toBe("http://localhost:3000/auth/error?reason=failed");
    expect(setCookies(res)[SESSION_COOKIE]).toBeUndefined();
    expect(setCookies(res)[FLOW_COOKIE].raw).toMatch(/Max-Age=0/);
  });

  it("does not trust a callback without our flow cookie (login CSRF); restarts sign-in", async () => {
    const { oidc, GET } = await load();
    const res = await GET(makeRequest("/auth/callback?code=attacker-code&state=x"));
    expect(res.headers.get("location")).toBe("http://localhost:3000/auth/login");
    expect(oidc.authorizationCodeGrant).not.toHaveBeenCalled();
    expect(setCookies(res)[SESSION_COOKIE]).toBeUndefined();
  });

  it("ignores a tampered flow cookie", async () => {
    const { oidc, GET } = await load();
    const res = await GET(
      makeRequest("/auth/callback?code=c&state=s", { cookies: { [FLOW_COOKIE]: "forged" } }),
    );
    expect(res.headers.get("location")).toBe("http://localhost:3000/auth/login");
    expect(oidc.authorizationCodeGrant).not.toHaveBeenCalled();
  });

  it("shows 'cancelled' when the user cancels at Cognito", async () => {
    const { oidc, GET } = await load();
    const res = await GET(
      makeRequest("/auth/callback?error=access_denied", { cookies: await flowCookie() }),
    );
    expect(res.headers.get("location")).toBe("http://localhost:3000/auth/error?reason=cancelled");
    expect(oidc.authorizationCodeGrant).not.toHaveBeenCalled();
  });

  it("shows 'failed' for other Cognito errors", async () => {
    const { GET } = await load();
    const res = await GET(
      makeRequest("/auth/callback?error=server_error", { cookies: await flowCookie() }),
    );
    expect(res.headers.get("location")).toBe("http://localhost:3000/auth/error?reason=failed");
  });
});
