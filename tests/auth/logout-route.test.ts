import { describe, expect, it, vi } from "vitest";
import { POST } from "@/app/auth/logout/route";
import { SESSION_COOKIE } from "@/server/auth/cookies";
import { makeRequest, sessionCookie, setCookies } from "../helpers";

const DOMAIN = "https://credentialtrack-test.auth.ap-southeast-2.amazoncognito.com";

describe("POST /auth/logout", () => {
  it("revokes the refresh token, clears the session and goes to Cognito logout", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));

    const res = await POST(
      makeRequest("/auth/logout", {
        method: "POST",
        cookies: await sessionCookie(),
        headers: { origin: "http://localhost:3000" },
      }),
    );

    // 1. Refresh token revoked server-to-server with client authentication.
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${DOMAIN}/oauth2/revoke`);
    const headers = init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("test-client-id:test-client-secret").toString("base64")}`,
    );
    expect(String(init!.body)).toContain("token=synthetic-refresh-token");

    // 2. Our session cookie is deleted.
    expect(setCookies(res)[SESSION_COOKIE].raw).toMatch(/Max-Age=0/);

    // 3. Browser goes to Cognito logout, which returns to our home page.
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${DOMAIN}/logout`);
    expect(location.searchParams.get("client_id")).toBe("test-client-id");
    expect(location.searchParams.get("logout_uri")).toBe("http://localhost:3000");
  });

  it("still signs out locally if Cognito is unreachable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const res = await POST(
      makeRequest("/auth/logout", { method: "POST", cookies: await sessionCookie() }),
    );
    expect(res.status).toBe(303);
    expect(setCookies(res)[SESSION_COOKIE].raw).toMatch(/Max-Age=0/);
  });

  it("does not call Cognito revoke when there is no session", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const res = await POST(makeRequest("/auth/logout", { method: "POST" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(303);
  });

  it("rejects requests from another site (CSRF)", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const res = await POST(
      makeRequest("/auth/logout", {
        method: "POST",
        cookies: await sessionCookie(),
        headers: { origin: "https://evil.com" },
      }),
    );
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(setCookies(res)[SESSION_COOKIE]).toBeUndefined();
  });
});
