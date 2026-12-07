/**
 * Checks the CloudFront signing key given with `-c filesPublicKeyFile` (Stage 12.10).
 * Only a PEM PUBLIC key is accepted: the private key must never be read by CDK code, because
 * anything CDK reads can end up in the synthesized template.
 */
export function parseFilesPublicKeyPem(text: string): string {
  const pem = text.trim();
  if (
    !pem.startsWith("-----BEGIN PUBLIC KEY-----") ||
    !pem.endsWith("-----END PUBLIC KEY-----") ||
    pem.includes("PRIVATE KEY")
  ) {
    throw new Error("filesPublicKeyFile must contain a PEM PUBLIC key (never the private key)");
  }
  return pem;
}
