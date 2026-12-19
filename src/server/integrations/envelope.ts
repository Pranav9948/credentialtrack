import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  canonicalContext,
  outgoingSecretContext,
  signingSecretContext,
  type KmsCallOptions,
  type KmsContext,
  type KmsDataKeyGenerator,
  type KmsDecryptor,
} from "./kms";

/**
 * Envelope encryption of webhook signing secrets (Stage 13.2, design 6.3/6.4).
 *
 *   seal:  KMS GenerateDataKey (with the integration-bound context) -> AES-256-GCM encrypt the
 *          secret locally (random 12-byte IV, AAD = canonical context) -> zero the data key.
 *   open:  KMS Decrypt (same context) -> AES-256-GCM decrypt -> zero the data key. Used by the
 *          ingest Lambda (step 13.3); the web app has no decryptor.
 *
 * The result of seal() matches the CHECK constraints of integration_signing_secrets and goes to
 * app.integration_secret_add(). Plaintext secrets and data keys are never logged or stored.
 */

export interface SecretIds {
  organizationId: string;
  integrationId: string;
  secretId: string;
}

/** Stage 15.4: an OUTGOING webhook secret belongs to an endpoint, not an integration. */
export interface OutgoingSecretIds {
  organizationId: string;
  endpointId: string;
  secretId: string;
}

export interface SealedSecret {
  kmsKeyArn: string;
  encryptedDataKey: Buffer;
  iv: Buffer;
  ciphertext: Buffer;
  authTag: Buffer;
}

const SECRET_PREFIX = "whsec_";
/** whsec_ + base64url of 32 random bytes (43 characters). */
export const SIGNING_SECRET_PATTERN = /^whsec_[A-Za-z0-9_-]{43}$/;
const KMS_KEY_ARN = /^arn:aws[a-z-]*:kms:[a-z0-9-]+:[0-9]{12}:key\/[A-Za-z0-9-]{1,128}$/;

/** A new random signing secret (32 bytes, about 256 bits). */
export function generateSigningSecret(): string {
  return SECRET_PREFIX + randomBytes(32).toString("base64url");
}

export class EnvelopeError extends Error {
  constructor(readonly code: "invalid_secret" | "invalid_data_key" | "decrypt_failed") {
    super(`Signing secret envelope: ${code}`);
    this.name = "EnvelopeError";
  }
}

export async function sealSigningSecret(
  kms: KmsDataKeyGenerator,
  ids: SecretIds,
  secret: string,
  options?: KmsCallOptions,
): Promise<SealedSecret> {
  return seal(kms, signingSecretContext(ids), secret, options);
}

/** Stage 15.4: seals an outgoing webhook secret (context: organization, endpoint, secret). */
export async function sealOutgoingSigningSecret(
  kms: KmsDataKeyGenerator,
  ids: OutgoingSecretIds,
  secret: string,
  options?: KmsCallOptions,
): Promise<SealedSecret> {
  return seal(kms, outgoingSecretContext(ids), secret, options);
}

async function seal(
  kms: KmsDataKeyGenerator,
  context: KmsContext,
  secret: string,
  options?: KmsCallOptions,
): Promise<SealedSecret> {
  if (!SIGNING_SECRET_PATTERN.test(secret)) throw new EnvelopeError("invalid_secret");
  const dataKey = await kms.generateDataKey(context, options);
  try {
    if (dataKey.plaintext.length !== 32) throw new EnvelopeError("invalid_data_key");
    if (
      dataKey.encryptedDataKey.length < 1 ||
      dataKey.encryptedDataKey.length > 1024 ||
      !KMS_KEY_ARN.test(dataKey.keyArn)
    ) {
      throw new EnvelopeError("invalid_data_key");
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", dataKey.plaintext, iv);
    cipher.setAAD(Buffer.from(canonicalContext(context), "utf8"));
    const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return {
      kmsKeyArn: dataKey.keyArn,
      encryptedDataKey: Buffer.from(dataKey.encryptedDataKey),
      iv,
      ciphertext,
      authTag: cipher.getAuthTag(),
    };
  } finally {
    dataKey.plaintext.fill(0);
  }
}

export async function openSigningSecret(
  kms: KmsDecryptor,
  ids: SecretIds,
  sealed: Omit<SealedSecret, "kmsKeyArn">,
  options?: KmsCallOptions,
): Promise<string> {
  return open(kms, signingSecretContext(ids), sealed, options);
}

/** Stage 15.4: opens an outgoing webhook secret (used only by the Automation API Lambda). */
export async function openOutgoingSigningSecret(
  kms: KmsDecryptor,
  ids: OutgoingSecretIds,
  sealed: Omit<SealedSecret, "kmsKeyArn">,
  options?: KmsCallOptions,
): Promise<string> {
  return open(kms, outgoingSecretContext(ids), sealed, options);
}

async function open(
  kms: KmsDecryptor,
  context: KmsContext,
  sealed: Omit<SealedSecret, "kmsKeyArn">,
  options?: KmsCallOptions,
): Promise<string> {
  if (sealed.iv.length !== 12 || sealed.authTag.length !== 16) {
    throw new EnvelopeError("decrypt_failed");
  }
  const dataKey = await kms.decrypt(sealed.encryptedDataKey, context, options);
  try {
    if (dataKey.length !== 32) throw new EnvelopeError("invalid_data_key");
    const decipher = createDecipheriv("aes-256-gcm", dataKey, sealed.iv);
    decipher.setAAD(Buffer.from(canonicalContext(context), "utf8"));
    decipher.setAuthTag(sealed.authTag);
    let secret: string;
    try {
      secret = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString(
        "utf8",
      );
    } catch {
      throw new EnvelopeError("decrypt_failed");
    }
    if (!SIGNING_SECRET_PATTERN.test(secret)) throw new EnvelopeError("decrypt_failed");
    return secret;
  } finally {
    dataKey.fill(0);
  }
}
