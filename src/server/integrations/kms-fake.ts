import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  KmsError,
  canonicalContext,
  type GeneratedDataKey,
  type KmsDataKeyGenerator,
  type KmsDecryptor,
  type SigningSecretContext,
} from "./kms";

/**
 * A local stand-in for KMS (development and tests only; refused in production by config.ts).
 * Data keys are wrapped with AES-256-GCM under a master key derived from
 * INTEGRATIONS_FAKE_KMS_KEY, with the canonical encryption context as additional data - so,
 * like real KMS, a different context (another integration, organization or secret) cannot
 * decrypt. Not a security boundary: anyone with the master key can unwrap.
 */
export const FAKE_KMS_KEY_ARN =
  "arn:aws:kms:local-fake-1:000000000000:key/credentialtrack-fake-integration-secrets";

const MAGIC = Buffer.from("ctfk1");

export class FakeKms implements KmsDataKeyGenerator, KmsDecryptor {
  readonly keyArn = FAKE_KMS_KEY_ARN;
  private readonly masterKey: Buffer;

  /** `secret`: at least 32 characters (INTEGRATIONS_FAKE_KMS_KEY). */
  constructor(secret: string) {
    if (typeof secret !== "string" || secret.length < 32) {
      throw new TypeError("The fake KMS key must be at least 32 characters");
    }
    this.masterKey = createHash("sha256").update(`ct-fake-kms:${secret}`).digest();
  }

  async generateDataKey(context: SigningSecretContext): Promise<GeneratedDataKey> {
    const plaintext = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.masterKey, iv);
    cipher.setAAD(Buffer.from(canonicalContext(context), "utf8"));
    const wrapped = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      plaintext: new Uint8Array(plaintext),
      encryptedDataKey: new Uint8Array(Buffer.concat([MAGIC, iv, cipher.getAuthTag(), wrapped])),
      keyArn: this.keyArn,
    };
  }

  async decrypt(encryptedDataKey: Uint8Array, context: SigningSecretContext): Promise<Uint8Array> {
    const blob = Buffer.from(encryptedDataKey);
    if (blob.length !== MAGIC.length + 12 + 16 + 32 || !blob.subarray(0, 5).equals(MAGIC)) {
      throw new KmsError("invalid_ciphertext");
    }
    const iv = blob.subarray(5, 17);
    const tag = blob.subarray(17, 33);
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.masterKey, iv);
      decipher.setAAD(Buffer.from(canonicalContext(context), "utf8"));
      decipher.setAuthTag(tag);
      return new Uint8Array(Buffer.concat([decipher.update(blob.subarray(33)), decipher.final()]));
    } catch {
      throw new KmsError("invalid_ciphertext");
    }
  }
}
