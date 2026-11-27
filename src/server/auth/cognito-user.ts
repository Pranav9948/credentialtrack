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
