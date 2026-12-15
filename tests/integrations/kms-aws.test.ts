import { randomUUID } from "node:crypto";
import { DecryptCommand, GenerateDataKeyCommand } from "@aws-sdk/client-kms";
import { describe, expect, it } from "vitest";
import {
  openSigningSecret,
  sealSigningSecret,
  generateSigningSecret,
} from "@/server/integrations/envelope";
import { KmsError, signingSecretContext } from "@/server/integrations/kms";
import {
  createAwsKmsDataKeyGenerator,
  createAwsKmsDecryptor,
  kmsErrorCode,
} from "@/server/integrations/kms-aws";

/**
 * Stage 13.2 (T4): the KMS adapters with a fake SDK client (NO AWS calls). Checks the exact
 * commands (key pinned, AES_256, the five-key encryption context) and the error mapping.
 */
type Sent = {
  command: { constructor: { name: string }; input: Record<string, unknown> };
  options?: unknown;
};
const KEY_ARN = "arn:aws:kms:ap-southeast-2:123456789012:key/11111111-2222-3333-4444-555555555555";

function fakeClient(answer: (command: Sent["command"]) => unknown) {
  const sent: Sent[] = [];
  const client = {
    send: async (command: Sent["command"], options?: unknown) => {
      sent.push({ command, options });
      const r = answer(command);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { client: client as never, sent };
}
const awsError = (name: string) => Object.assign(new Error(`${name}: secret detail`), { name });
const ids = () => ({
  organizationId: randomUUID(),
  integrationId: randomUUID(),
  secretId: randomUUID(),
});

describe("GenerateDataKey", () => {
  it("pins the key, asks for AES_256 with the exact context, passes the abort signal", async () => {
    const plaintext = new Uint8Array(32).fill(7);
    const { client, sent } = fakeClient(() => ({
      Plaintext: plaintext,
      CiphertextBlob: new Uint8Array([1, 2, 3]),
      KeyId: KEY_ARN,
    }));
    const i = ids();
    const signal = AbortSignal.timeout(5000);
    const key = await createAwsKmsDataKeyGenerator(client, KEY_ARN).generateDataKey(
      signingSecretContext(i),
      { signal },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].command).toBeInstanceOf(GenerateDataKeyCommand);
    expect(sent[0].command.input).toEqual({
      KeyId: KEY_ARN,
      KeySpec: "AES_256",
      EncryptionContext: {
        app: "credentialtrack",
        purpose: "webhook-signing-secret",
        organizationId: i.organizationId,
        integrationId: i.integrationId,
        secretId: i.secretId,
      },
    });
    expect(sent[0].options).toEqual({ abortSignal: signal });
    expect(key).toEqual({
      plaintext,
      encryptedDataKey: new Uint8Array([1, 2, 3]),
      keyArn: KEY_ARN,
    });
  });

  it("an incomplete answer is refused and its plaintext zeroed", async () => {
    const plaintext = new Uint8Array(32).fill(9);
    const { client } = fakeClient(() => ({ Plaintext: plaintext, KeyId: KEY_ARN }));
    await expect(
      createAwsKmsDataKeyGenerator(client, KEY_ARN).generateDataKey(signingSecretContext(ids())),
    ).rejects.toEqual(new KmsError("unavailable"));
    expect([...plaintext].every((b) => b === 0)).toBe(true);
  });

  it("works end to end with the envelope (sealed by 'KMS', opened by 'KMS')", async () => {
    // A toy KMS: the 'encrypted' data key is the plaintext reversed (enough to prove wiring).
    let lastContext: unknown;
    const { client } = fakeClient((command) => {
      lastContext = command.input.EncryptionContext;
      if (command instanceof GenerateDataKeyCommand) {
        const key = new Uint8Array(32).map((_, n) => n);
        return {
          Plaintext: key,
          CiphertextBlob: Uint8Array.from([...key].reverse()),
          KeyId: KEY_ARN,
        };
      }
      return {
        Plaintext: Uint8Array.from([...(command.input.CiphertextBlob as Uint8Array)].reverse()),
      };
    });
    const i = ids();
    const secret = generateSigningSecret();
    const sealed = await sealSigningSecret(
      createAwsKmsDataKeyGenerator(client, KEY_ARN),
      i,
      secret,
    );
    expect(await openSigningSecret(createAwsKmsDecryptor(client, KEY_ARN), i, sealed)).toBe(secret);
    expect(lastContext).toEqual(signingSecretContext(i));
  });
});

describe("Decrypt", () => {
  it("pins the key and sends the exact context", async () => {
    const { client, sent } = fakeClient(() => ({ Plaintext: new Uint8Array(32) }));
    const i = ids();
    await createAwsKmsDecryptor(client, KEY_ARN).decrypt(
      new Uint8Array([5]),
      signingSecretContext(i),
    );
    expect(sent[0].command).toBeInstanceOf(DecryptCommand);
    expect(sent[0].command.input).toEqual({
      KeyId: KEY_ARN,
      CiphertextBlob: new Uint8Array([5]),
      EncryptionContext: signingSecretContext(i),
    });
  });
});

describe("error mapping (the AWS message is never kept)", () => {
  it.each([
    ["InvalidCiphertextException", "invalid_ciphertext"],
    ["IncorrectKeyException", "invalid_ciphertext"],
    ["AccessDeniedException", "access_denied"],
    ["NotFoundException", "access_denied"],
    ["DisabledException", "access_denied"],
    ["KMSInvalidStateException", "access_denied"],
    ["ThrottlingException", "throttled"],
    ["LimitExceededException", "throttled"],
    ["TimeoutError", "unavailable"],
  ])("%s -> %s", async (name, code) => {
    expect(kmsErrorCode(awsError(name))).toBe(code);
    const { client } = fakeClient(() => awsError(name));
    const error = await createAwsKmsDecryptor(client, KEY_ARN)
      .decrypt(new Uint8Array([1]), signingSecretContext(ids()))
      .catch((e: Error) => e);
    expect(error).toEqual(new KmsError(code as never));
    expect((error as Error).message).not.toContain("secret detail");
  });
});
