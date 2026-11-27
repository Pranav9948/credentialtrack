import * as oidc from "openid-client";
import { env } from "@/lib/env";
import { getServerEnv } from "@/server/env";

/** Scopes requested from Cognito. aws.cognito.signin.user.admin lets users edit their profile. */
export const SCOPES = "openid email profile aws.cognito.signin.user.admin";

export function callbackUrl(): string {
  return `${env.NEXT_PUBLIC_APP_URL}/auth/callback`;
}

let configPromise: Promise<oidc.Configuration> | undefined;

/**
 * Cognito OpenID configuration (endpoints + public signing keys), discovered once from
 * <issuer>/.well-known/openid-configuration and cached for the life of the server process.
 * The client secret is sent with HTTP Basic auth, server-to-server only.
 *
 * enableNonRepudiationChecks: also verify every ID token's signature against Cognito's
 * public keys (JWKS). openid-client otherwise relies on TLS alone for tokens received
 * directly from the token endpoint; checking the signature too is defense in depth.
 */
export function getOidcConfig(): Promise<oidc.Configuration> {
  if (!configPromise) {
    const { COGNITO_ISSUER_URL, COGNITO_CLIENT_ID, COGNITO_CLIENT_SECRET } = getServerEnv();
    configPromise = oidc
      .discovery(
        new URL(COGNITO_ISSUER_URL),
        COGNITO_CLIENT_ID,
        undefined,
        oidc.ClientSecretBasic(COGNITO_CLIENT_SECRET),
        { execute: [oidc.enableNonRepudiationChecks] },
      )
      .catch((error: unknown) => {
        configPromise = undefined; // retry on the next request
        throw error;
      });
  }
  return configPromise;
}
