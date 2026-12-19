import "server-only";

/**
 * KMS for webhook signing secrets (Stage 13.2, design Section 6). Two separate capabilities, so
 * code that only needs one cannot use the other:
 *
 *   KmsDataKeyGenerator  the web app: kms:GenerateDataKey only (it never decrypts)
 *   KmsDecryptor         the ingest Lambda (step 13.3): kms:Decrypt only
 *
 * Implementations: kms-aws.ts (AWS SDK) and kms-fake.ts (local development and tests). Both
 * refuse to decrypt unless the exact same encryption context is supplied - like real KMS.
 *
 * Errors are KmsError with a short code; messages never contain key material, ciphertext or the
 * AWS error text.
 */

/** The encryption context of one signing secret (design 6.2). Every value is a fixed string. */
export interface SigningSecretContext {
  app: "credentialtrack";
  purpose: "webhook-signing-secret";
  organizationId: string;
  integrationId: string;
  secretId: string;
}

/**
 * Stage 15.4: the encryption context of one OUTGOING webhook signing secret (design 15.1,
 * threat T6) - a different purpose and an endpoint instead of an integration, so an inbound
 * secret can never be opened as an outgoing one, or the other way round.
 */
export interface OutgoingSecretContext {
  app: "credentialtrack";
  purpose: "outgoing-webhook-signing-secret";
  organizationId: string;
  endpointId: string;
  secretId: string;
}

export type KmsContext = SigningSecretContext | OutgoingSecretContext;

export interface GeneratedDataKey {
  /** The plaintext AES-256 data key. The caller MUST zero it (fill(0)) after use. */
  plaintext: Uint8Array;
  /** The data key encrypted under the KMS key (stored as encrypted_data_key). */
  encryptedDataKey: Uint8Array;
  /** The ARN of the KMS key that encrypted it (stored as kms_key_arn). */
  keyArn: string;
}

export interface KmsCallOptions {
  /** Bounds the call in time; the AWS adapter passes it to the SDK as abortSignal. */
  signal?: AbortSignal;
}

export interface KmsDataKeyGenerator {
  generateDataKey(context: KmsContext, options?: KmsCallOptions): Promise<GeneratedDataKey>;
}

export interface KmsDecryptor {
  /** Returns the plaintext data key; the caller MUST zero it after use. */
  decrypt(
    encryptedDataKey: Uint8Array,
    context: KmsContext,
    options?: KmsCallOptions,
  ): Promise<Uint8Array>;
}

export type KmsErrorCode = "invalid_ciphertext" | "access_denied" | "throttled" | "unavailable";

export class KmsError extends Error {
  constructor(readonly code: KmsErrorCode) {
    super(`KMS request failed: ${code}`);
    this.name = "KmsError";
  }
}

/** KMS encryption-context keys must be exactly these five (IAM conditions, design 15). */
export const CONTEXT_KEYS = [
  "app",
  "purpose",
  "organizationId",
  "integrationId",
  "secretId",
] as const;
/** The five keys of an outgoing secret's context. */
export const OUTGOING_CONTEXT_KEYS = [
  "app",
  "purpose",
  "organizationId",
  "endpointId",
  "secretId",
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Builds the context for one secret; refuses anything that is not a UUID. */
export function signingSecretContext(ids: {
  organizationId: string;
  integrationId: string;
  secretId: string;
}): SigningSecretContext {
  for (const key of ["organizationId", "integrationId", "secretId"] as const) {
    if (typeof ids[key] !== "string" || !UUID.test(ids[key])) {
      throw new TypeError(`${key} must be a UUID`);
    }
  }
  return {
    app: "credentialtrack",
    purpose: "webhook-signing-secret",
    organizationId: ids.organizationId.toLowerCase(),
    integrationId: ids.integrationId.toLowerCase(),
    secretId: ids.secretId.toLowerCase(),
  };
}

/** Builds the context of one outgoing secret; refuses anything that is not a UUID. */
export function outgoingSecretContext(ids: {
  organizationId: string;
  endpointId: string;
  secretId: string;
}): OutgoingSecretContext {
  for (const key of ["organizationId", "endpointId", "secretId"] as const) {
    if (typeof ids[key] !== "string" || !UUID.test(ids[key])) {
      throw new TypeError(`${key} must be a UUID`);
    }
  }
  return {
    app: "credentialtrack",
    purpose: "outgoing-webhook-signing-secret",
    organizationId: ids.organizationId.toLowerCase(),
    endpointId: ids.endpointId.toLowerCase(),
    secretId: ids.secretId.toLowerCase(),
  };
}

/** The context as KMS's EncryptionContext map (exactly the five keys of its purpose). */
export function contextMap(context: KmsContext): Record<string, string> {
  if (context.purpose === "outgoing-webhook-signing-secret") {
    return Object.fromEntries(OUTGOING_CONTEXT_KEYS.map((key) => [key, context[key]]));
  }
  return Object.fromEntries(CONTEXT_KEYS.map((key) => [key, context[key]]));
}

/**
 * Canonical JSON of the context (keys sorted, no spaces): the AES-GCM additional authenticated
 * data, so the stored ciphertext is bound to its integration as well (design 6.2).
 */
export function canonicalContext(context: KmsContext): string {
  const map = contextMap(context);
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(map)
        .sort()
        .map((k) => [k, map[k]]),
    ),
  );
}
