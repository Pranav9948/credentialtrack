import "server-only";
import { createPrivateKey, sign, type KeyObject } from "node:crypto";

/**
 * CloudFront signed URLs with a CANNED policy (Stage 9.3), using Node's built-in crypto - the same
 * algorithm as @aws-sdk/cloudfront-signer, without the extra dependency:
 *
 *   policy     {"Statement":[{"Resource":"<url>","Condition":{"DateLessThan":{"AWS:EpochTime":<exp>}}}]}
 *   signature  RSA-SHA1 over the policy, base64 with "+=/" replaced by "-_~"
 *   url        <url>[?|&]Expires=<exp>&Signature=<signature>&Key-Pair-Id=<key pair id>
 *
 * The private key stays on the server (Secrets Manager in production); only the signed URL leaves.
 */
export interface CloudFrontSigner {
  sign(url: string, expiresAt: Date): string;
}

export function createCloudFrontSigner(options: {
  keyPairId: string;
  privateKeyPem: string;
}): CloudFrontSigner {
  if (!/^[A-Z0-9]{8,32}$/.test(options.keyPairId))
    throw new Error("Invalid CloudFront key pair id");
  const key: KeyObject = createPrivateKey(options.privateKeyPem);
  if (key.asymmetricKeyType !== "rsa") throw new Error("CloudFront signing needs an RSA key");

  return {
    sign(url: string, expiresAt: Date): string {
      const exp = Math.floor(expiresAt.getTime() / 1000);
      const policy = JSON.stringify({
        Statement: [{ Resource: url, Condition: { DateLessThan: { "AWS:EpochTime": exp } } }],
      });
      const signature = sign("RSA-SHA1", Buffer.from(policy), key)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/=/g, "_")
        .replace(/\//g, "~");
      const join = url.includes("?") ? "&" : "?";
      return `${url}${join}Expires=${exp}&Signature=${signature}&Key-Pair-Id=${options.keyPairId}`;
    },
  };
}

/** The canned policy text for a URL (tests verify signatures against it). */
export function cannedPolicy(url: string, expiresAt: Date): string {
  return JSON.stringify({
    Statement: [
      {
        Resource: url,
        Condition: { DateLessThan: { "AWS:EpochTime": Math.floor(expiresAt.getTime() / 1000) } },
      },
    ],
  });
}
