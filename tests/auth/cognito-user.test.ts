import { describe, expect, it, vi } from "vitest";
import { updateUserName } from "@/server/auth/cognito-user";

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
