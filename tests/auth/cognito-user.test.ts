import { describe, expect, it, vi } from "vitest";
import { updateUserName, verifyAccessToken } from "@/server/auth/cognito-user";
import { captureLogs } from "@/server/log/logger";

describe("updateUserName (Cognito UpdateUserAttributes)", () => {
  it("calls the regional Cognito API with the user's access token", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));

    await updateUserName("synthetic-access-token", "Test Learner Two");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://cognito-idp.ap-southeast-2.amazonaws.com/");
    const headers = init!.headers as Record<string, string>;
    expect(headers["X-Amz-Target"]).toBe("AWSCognitoIdentityProviderService.UpdateUserAttributes");
    expect(headers["Content-Type"]).toBe("application/x-amz-json-1.1");
    expect(JSON.parse(String(init!.body))).toEqual({
      AccessToken: "synthetic-access-token",
      UserAttributes: [{ Name: "name", Value: "Test Learner Two" }],
    });
  });

  it("throws on failure without including the token in the error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ __type: "NotAuthorizedException" }), { status: 400 }),
    );
    const error = await updateUserName("synthetic-access-token", "X").catch((e: Error) => e);
    expect(String(error)).toContain("NotAuthorizedException");
    expect(String(error)).not.toContain("synthetic-access-token");
  });
});

describe("verifyAccessToken (Cognito GetUser, Stage 8.9, fail closed)", () => {
  const TOKEN = "synthetic-access-token-xyz";
  const reply = (status: number, body: unknown) =>
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it("calls GetUser with the access token, a 5 s timeout and no caching", async () => {
    const fetchMock = reply(200, { Username: "u" });
    expect(await verifyAccessToken(TOKEN)).toBe("valid");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://cognito-idp.ap-southeast-2.amazonaws.com/");
    const headers = init!.headers as Record<string, string>;
    expect(headers["X-Amz-Target"]).toBe("AWSCognitoIdentityProviderService.GetUser");
    expect(JSON.parse(String(init!.body))).toEqual({ AccessToken: TOKEN });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect(init!.cache).toBe("no-store");
  });

  it.each(["NotAuthorizedException", "UserNotFoundException", "com.amazon#NotAuthorizedException"])(
    "400 %s -> revoked",
    async (type) => {
      reply(400, { __type: type, message: "Access Token has been revoked" });
      expect(await verifyAccessToken(TOKEN)).toBe("revoked");
    },
  );

  it.each([
    [400, { __type: "TooManyRequestsException" }],
    [400, "not json"],
    [500, { __type: "InternalErrorException" }],
    [503, {}],
    [403, {}],
  ])("%s %j -> unavailable (never treated as valid)", async (status, body) => {
    reply(status, body);
    expect(await verifyAccessToken(TOKEN)).toBe("unavailable");
  });

  it("network error or timeout -> unavailable, never throws", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await verifyAccessToken(TOKEN)).toBe("unavailable");
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new DOMException("The operation timed out.", "TimeoutError"),
    );
    expect(await verifyAccessToken(TOKEN)).toBe("unavailable");
  });

  it("never logs the token", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error(`boom ${TOKEN}`));
    const { text } = await captureLogs(() => verifyAccessToken(TOKEN));
    expect(text).not.toContain(TOKEN);
  });
});
