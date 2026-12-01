import "server-only";
import { getCognitoRegion } from "@/server/env";

/**
 * Updates the signed-in user's own "name" attribute in Cognito.
 *
 * Uses Cognito's UpdateUserAttributes API with the user's ACCESS TOKEN (requires the
 * aws.cognito.signin.user.admin scope). No AWS credentials are involved: users can only
 * ever change their own profile.
 */
export async function updateUserName(accessToken: string, name: string): Promise<void> {
  const response = await fetch(`https://cognito-idp.${getCognitoRegion()}.amazonaws.com/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-amz-json-1.1",
      "X-Amz-Target": "AWSCognitoIdentityProviderService.UpdateUserAttributes",
    },
    body: JSON.stringify({
      AccessToken: accessToken,
      UserAttributes: [{ Name: "name", Value: name }],
    }),
    signal: AbortSignal.timeout(5000),
    cache: "no-store",
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { __type?: string };
    // Log the error type only (never the token).
    throw new Error(`UpdateUserAttributes failed (${response.status} ${body.__type ?? "unknown"})`);
  }
}

/** Result of a live access-token check (Stage 8.9). */
export type AccessTokenStatus = "valid" | "revoked" | "unavailable";

/**
 * Asks Cognito whether the signed-in user's ACCESS TOKEN is still accepted, using Cognito's
 * GetUser API (same mechanism and scope as updateUserName: aws.cognito.signin.user.admin).
 * After sign-out (token revocation is enabled on the app client), user disabling or deletion,
 * Cognito refuses the token.
 *
 *   "valid"       Cognito accepted it
 *   "revoked"     Cognito refused it (NotAuthorized / user not found)
 *   "unavailable" anything else: timeout (5 s), network error, 5xx, unexpected answer
 * Never throws and never logs or returns the token.
 */
export async function verifyAccessToken(accessToken: string): Promise<AccessTokenStatus> {
  try {
    const response = await fetch(`https://cognito-idp.${getCognitoRegion()}.amazonaws.com/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "AWSCognitoIdentityProviderService.GetUser",
      },
      body: JSON.stringify({ AccessToken: accessToken }),
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
    });
    if (response.ok) return "valid";
    if (response.status === 400) {
      const body = (await response.json().catch(() => ({}))) as { __type?: string };
      const type = (body.__type ?? "").split("#").pop();
      if (type === "NotAuthorizedException" || type === "UserNotFoundException") return "revoked";
    }
    return "unavailable";
  } catch {
    return "unavailable";
  }
}
