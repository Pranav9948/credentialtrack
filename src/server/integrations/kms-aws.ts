import "server-only";
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from "@aws-sdk/client-kms";
import {
  KmsError,
  contextMap,
  type GeneratedDataKey,
  type KmsCallOptions,
  type KmsDataKeyGenerator,
  type KmsDecryptor,
  type KmsErrorCode,
  type SigningSecretContext,
} from "./kms";

/**
 * The real KMS adapters (Stage 13.2): AWS SDK v3. Credentials come from the runtime (ECS task
 * role or Lambda execution role), never from configuration. The key is always named explicitly
 * (KeyId), also for Decrypt, so a ciphertext of another key is refused.
 *
 * IAM (design 15, step 13.8): the web role gets kms:GenerateDataKey only, the ingest Lambda
 * kms:Decrypt only, both conditioned on the encryption context.
 */
export type KmsSend = Pick<KMSClient, "send">;

const abortable = (options?: KmsCallOptions) =>
  options?.signal ? { abortSignal: options.signal } : undefined;

/** Maps an SDK error to a short code (the AWS message is never kept). */
export function kmsErrorCode(error: unknown): KmsErrorCode {
  const name = (error as { name?: unknown })?.name;
  switch (name) {
    case "InvalidCiphertextException":
    case "IncorrectKeyException":
      return "invalid_ciphertext";
    case "AccessDeniedException":
    case "NotFoundException":
    case "DisabledException":
    case "KMSInvalidStateException":
      return "access_denied";
    case "ThrottlingException":
    case "LimitExceededException":
      return "throttled";
    default:
      return "unavailable";
  }
}

export function createAwsKmsDataKeyGenerator(client: KmsSend, keyArn: string): KmsDataKeyGenerator {
  return {
    async generateDataKey(context: SigningSecretContext, options?: KmsCallOptions) {
      let result;
      try {
        result = await client.send(
          new GenerateDataKeyCommand({
            KeyId: keyArn,
            KeySpec: "AES_256",
            EncryptionContext: contextMap(context),
          }),
          abortable(options),
        );
      } catch (error) {
        throw new KmsError(kmsErrorCode(error));
      }
      if (!result.Plaintext || !result.CiphertextBlob || !result.KeyId) {
        result.Plaintext?.fill(0);
        throw new KmsError("unavailable");
      }
      const key: GeneratedDataKey = {
        plaintext: result.Plaintext,
        encryptedDataKey: result.CiphertextBlob,
        keyArn: result.KeyId,
      };
      return key;
    },
  };
}

export function createAwsKmsDecryptor(client: KmsSend, keyArn: string): KmsDecryptor {
  return {
    async decrypt(encryptedDataKey, context, options) {
      let result;
      try {
        result = await client.send(
          new DecryptCommand({
            KeyId: keyArn,
            CiphertextBlob: encryptedDataKey,
            EncryptionContext: contextMap(context),
          }),
          abortable(options),
        );
      } catch (error) {
        throw new KmsError(kmsErrorCode(error));
      }
      if (!result.Plaintext) throw new KmsError("unavailable");
      return result.Plaintext;
    },
  };
}

/** A KMS client for one region (credentials from the runtime). */
export function createKmsClient(region: string): KMSClient {
  return new KMSClient({ region, maxAttempts: 2 });
}
