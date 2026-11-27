import { vi } from "vitest";
import type * as OidcModule from "openid-client";

/**
 * Replaces the network-calling parts of openid-client with mocks; everything else
 * (URL building, PKCE, random values) is the real library.
 */
export async function mockOpenIdClient(
  importOriginal: () => Promise<typeof OidcModule>,
): Promise<typeof OidcModule> {
  const actual = await importOriginal();
  return {
    ...actual,
    discovery: vi.fn(),
    authorizationCodeGrant: vi.fn(),
    refreshTokenGrant: vi.fn(),
  };
}

/** A real openid-client Configuration for a fake Cognito pool (no network). */
export function fakeConfiguration(oidc: typeof OidcModule) {
  return new oidc.Configuration(
    {
      issuer: "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_TEST",
      authorization_endpoint:
        "https://credentialtrack-test.auth.ap-southeast-2.amazoncognito.com/oauth2/authorize",
      token_endpoint:
        "https://credentialtrack-test.auth.ap-southeast-2.amazoncognito.com/oauth2/token",
      jwks_uri:
        "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_TEST/.well-known/jwks.json",
    },
    "test-client-id",
    undefined,
    oidc.ClientSecretBasic("test-client-secret"),
  );
}
