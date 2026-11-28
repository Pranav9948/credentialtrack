import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FLOW_COOKIE } from "@/server/auth/cookies";
import { readFlow } from "@/server/auth/flow";
import { makeJar, makeRequest, makeSession, sessionCookie, setCookies } from "../helpers";
import { fakeConfiguration } from "./oidc-mock";

vi.mock("openid-client", async (importOriginal) =>
  (await import("./oidc-mock")).mockOpenIdClient(importOriginal),
);

async function load() {
  const oidc = await import("openid-client");
  const route = await import("@/app/auth/login/route");
  return { oidc, GET: route.GET };
}

beforeEach(() => {
  vi.resetModules();
});

describe("GET /auth/login", () => {
  it("redirects to Cognito with code flow, PKCE S256, state and nonce", async () => {
    const { oidc, GET } = await load();
    vi.mocked(oidc.discovery).mockResolvedValue(fakeConfiguration(oidc));

    const res = await GET(makeRequest("/auth/login?returnTo=/profile"));
    expect(res.status).toBe(303);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe(
      "https://credentialtrack-test.auth.ap-southeast-2.amazoncognito.com",
    );
    expect(location.pathname).toBe("/oauth2/authorize");
    const p = location.searchParams;
    expect(p.get("response_type")).toBe("code");
    expect(p.get("client_id")).toBe("test-client-id");
    expect(p.get("redirect_uri")).toBe("http://localhost:3000/auth/callback");
    expect(p.get("scope")).toBe("openid email profile aws.cognito.signin.user.admin");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("client_secret")).toBeNull(); // the secret never goes to the browser

    // The encrypted flow cookie holds the matching state, nonce, verifier and returnTo.
    const cookie = setCookies(res)[FLOW_COOKIE];
    expect(cookie.raw).toMatch(/HttpOnly/i);
    expect(cookie.raw).toMatch(/SameSite=lax/i);
    expect(cookie.raw).toMatch(/Max-Age=600/);
    const flow = (await readFlow(makeJar({ [FLOW_COOKIE]: cookie.value })))!;
    expect(flow.state).toBe(p.get("state"));
    expect(flow.nonce).toBe(p.get("nonce"));
    expect(flow.returnTo).toBe("/profile");
    const challenge = createHash("sha256").update(flow.codeVerifier).digest("base64url");
    expect(challenge).toBe(p.get("code_challenge"));
  });

  it("creates new random values on every attempt", async () => {
    const { oidc, GET } = await load();
    vi.mocked(oidc.discovery).mockResolvedValue(fakeConfiguration(oidc));
    const a = new URL((await GET(makeRequest("/auth/login"))).headers.get("location")!);
    const b = new URL((await GET(makeRequest("/auth/login"))).headers.get("location")!);
    expect(a.searchParams.get("state")).not.toBe(b.searchParams.get("state"));
    expect(a.searchParams.get("nonce")).not.toBe(b.searchParams.get("nonce"));
    expect(a.searchParams.get("code_challenge")).not.toBe(b.searchParams.get("code_challenge"));
  });

  it("ignores an unsafe returnTo (open redirect)", async () => {
    const { oidc, GET } = await load();
    vi.mocked(oidc.discovery).mockResolvedValue(fakeConfiguration(oidc));
    const res = await GET(makeRequest("/auth/login?returnTo=https://evil.com"));
    const flow = await readFlow(makeJar({ [FLOW_COOKIE]: setCookies(res)[FLOW_COOKIE].value }));
    expect(flow?.returnTo).toBe("/dashboard");
  });

  it("opens the Cognito sign-up page with screen=signup", async () => {
    const { oidc, GET } = await load();
    vi.mocked(oidc.discovery).mockResolvedValue(fakeConfiguration(oidc));
    const res = await GET(makeRequest("/auth/login?screen=signup"));
    expect(new URL(res.headers.get("location")!).pathname).toBe("/signup");
  });

  it("skips Cognito when already signed in with a complete session", async () => {
    const { oidc, GET } = await load();
    const complete = makeSession({
      user: { ...makeSession().user, dbUserId: "00000000-0000-4000-8000-0000000000ff" },
    });
    const res = await GET(
      makeRequest("/auth/login?returnTo=/profile", { cookies: await sessionCookie(complete) }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost:3000/profile");
    expect(oidc.discovery).not.toHaveBeenCalled();
  });

  it("sends an old session (no dbUserId) through sign-in again instead of looping", async () => {
    const { oidc, GET } = await load();
    vi.mocked(oidc.discovery).mockResolvedValue(fakeConfiguration(oidc));
    const res = await GET(
      makeRequest("/auth/login?returnTo=/org/northwind", { cookies: await sessionCookie() }),
    );
    expect(new URL(res.headers.get("location")!).pathname).toBe("/oauth2/authorize");
    const flow = await readFlow(makeJar({ [FLOW_COOKIE]: setCookies(res)[FLOW_COOKIE].value }));
    expect(flow?.returnTo).toBe("/org/northwind");
  });

  it("shows the error page when Cognito is unreachable", async () => {
    const { oidc, GET } = await load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(oidc.discovery).mockRejectedValue(new Error("network down"));
    const res = await GET(makeRequest("/auth/login"));
    expect(res.headers.get("location")).toBe("http://localhost:3000/auth/error?reason=unavailable");
    expect(setCookies(res)[FLOW_COOKIE]).toBeUndefined();
  });
});
