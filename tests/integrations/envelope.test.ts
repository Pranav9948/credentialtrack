import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EnvelopeError,
  SIGNING_SECRET_PATTERN,
  generateSigningSecret,
  openSigningSecret,
  sealSigningSecret,
} from "@/server/integrations/envelope";
import {
  KmsError,
  canonicalContext,
  signingSecretContext,
  type KmsDataKeyGenerator,
} from "@/server/integrations/kms";
import { FAKE_KMS_KEY_ARN, FakeKms } from "@/server/integrations/kms-fake";

/**
 * Stage 13.2 (T4): envelope encryption of webhook signing secrets with the fake KMS. The fake
 * behaves like KMS for what matters here: a different encryption context cannot decrypt.
 */
const KEY = "a-local-development-fake-kms-key-0123456789";
const ids = () => ({
  organizationId: randomUUID(),
  integrationId: randomUUID(),
  secretId: randomUUID(),
});

/** The database CHECK constraints of integration_signing_secrets (drizzle/0048). */
function fitsDatabase(sealed: Awaited<ReturnType<typeof sealSigningSecret>>) {
  expect(sealed.kmsKeyArn).toMatch(
    /^arn:aws[a-z-]*:kms:[a-z0-9-]+:[0-9]{12}:key\/[A-Za-z0-9-]{1,128}$/,
  );
  expect(sealed.encryptedDataKey.length).toBeGreaterThanOrEqual(1);
  expect(sealed.encryptedDataKey.length).toBeLessThanOrEqual(1024);
  expect(sealed.iv).toHaveLength(12);
  expect(sealed.authTag).toHaveLength(16);
  expect(sealed.ciphertext.length).toBeGreaterThanOrEqual(1);
  expect(sealed.ciphertext.length).toBeLessThanOrEqual(256);
}

describe("signing secrets", () => {
  it("are whsec_ + 43 base64url characters and random", () => {
    const a = generateSigningSecret();
    const b = generateSigningSecret();
    expect(a).toMatch(SIGNING_SECRET_PATTERN);
    expect(a).not.toBe(b);
  });
});

describe("encryption context", () => {
  it("has exactly the five keys; canonical JSON is sorted and stable", () => {
    const i = ids();
    const context = signingSecretContext(i);
    expect(Object.keys(context).sort()).toEqual(
      ["app", "integrationId", "organizationId", "purpose", "secretId"].sort(),
    );
    expect(context).toMatchObject({ app: "credentialtrack", purpose: "webhook-signing-secret" });
    expect(canonicalContext(context)).toBe(
      JSON.stringify({
        app: "credentialtrack",
        integrationId: i.integrationId,
        organizationId: i.organizationId,
        purpose: "webhook-signing-secret",
        secretId: i.secretId,
      }),
    );
  });

  it("refuses ids that are not UUIDs", () => {
    expect(() => signingSecretContext({ ...ids(), organizationId: "org-1" })).toThrow(TypeError);
    expect(() => signingSecretContext({ ...ids(), secretId: "" })).toThrow(TypeError);
  });
});

describe("seal and open (fake KMS)", () => {
  it("round-trips and fits the database constraints", async () => {
    const kms = new FakeKms(KEY);
    const i = ids();
    const secret = generateSigningSecret();
    const sealed = await sealSigningSecret(kms, i, secret);
    fitsDatabase(sealed);
    expect(sealed.kmsKeyArn).toBe(FAKE_KMS_KEY_ARN);
    expect(sealed.ciphertext.toString("utf8")).not.toContain(secret.slice(6));
    expect(await openSigningSecret(kms, i, sealed)).toBe(secret);
  });

  it.each(["organizationId", "integrationId", "secretId"] as const)(
    "another %s (a copied row) cannot be decrypted",
    async (key) => {
      const kms = new FakeKms(KEY);
      const i = ids();
      const sealed = await sealSigningSecret(kms, i, generateSigningSecret());
      await expect(openSigningSecret(kms, { ...i, [key]: randomUUID() }, sealed)).rejects.toEqual(
        new KmsError("invalid_ciphertext"),
      );
    },
  );

  it.each(["iv", "ciphertext", "authTag"] as const)("a changed %s is refused", async (field) => {
    const kms = new FakeKms(KEY);
    const i = ids();
    const sealed = await sealSigningSecret(kms, i, generateSigningSecret());
    const tampered = Buffer.from(sealed[field]);
    tampered[0] ^= 0x01;
    await expect(openSigningSecret(kms, i, { ...sealed, [field]: tampered })).rejects.toEqual(
      new EnvelopeError("decrypt_failed"),
    );
  });

  it("a different fake master key cannot decrypt", async () => {
    const i = ids();
    const sealed = await sealSigningSecret(new FakeKms(KEY), i, generateSigningSecret());
    await expect(openSigningSecret(new FakeKms(`${KEY}-other`), i, sealed)).rejects.toBeInstanceOf(
      KmsError,
    );
  });

  it("the plaintext data key is zeroed after sealing - also when sealing fails", async () => {
    const real = new FakeKms(KEY);
    const keys: Uint8Array[] = [];
    const spy: KmsDataKeyGenerator = {
      async generateDataKey(context) {
        const key = await real.generateDataKey(context);
        keys.push(key.plaintext);
        return key;
      },
    };
    await sealSigningSecret(spy, ids(), generateSigningSecret());
    const bad: KmsDataKeyGenerator = {
      async generateDataKey(context) {
        const key = await real.generateDataKey(context);
        keys.push(key.plaintext);
        return { ...key, keyArn: "not-an-arn" };
      },
    };
    await expect(sealSigningSecret(bad, ids(), generateSigningSecret())).rejects.toEqual(
      new EnvelopeError("invalid_data_key"),
    );
    expect(keys).toHaveLength(2);
    for (const key of keys) expect([...key].every((b) => b === 0)).toBe(true);
  });

  it("refuses to seal something that is not a signing secret", async () => {
    await expect(sealSigningSecret(new FakeKms(KEY), ids(), "password123")).rejects.toEqual(
      new EnvelopeError("invalid_secret"),
    );
  });

  it("errors never contain the secret or key material", async () => {
    const kms = new FakeKms(KEY);
    const i = ids();
    const secret = generateSigningSecret();
    const sealed = await sealSigningSecret(kms, i, secret);
    const error = await openSigningSecret(kms, { ...i, secretId: randomUUID() }, sealed).catch(
      (e: Error) => e,
    );
    const text = `${(error as Error).message} ${JSON.stringify(error)}`;
    expect(text).not.toContain(secret);
    expect(text).not.toContain(sealed.ciphertext.toString("base64"));
    expect(text).not.toContain(KEY);
  });

  it("the fake KMS needs a key of at least 32 characters", () => {
    expect(() => new FakeKms("short")).toThrow(TypeError);
  });
});
