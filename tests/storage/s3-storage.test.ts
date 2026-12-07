import { generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cannedPolicy, createCloudFrontSigner } from "@/server/storage/cloudfront";
import {
  resolveFileStorage,
  getFileStorage,
  setFileStorageForTests,
} from "@/server/storage/config";
import { newStorageKey, objectName } from "@/server/storage/keys";
import { S3FileStorage, type S3Operations } from "@/server/storage/s3";

/**
 * Stage 9.3: the S3 / CloudFront driver with a MOCKED S3 client (no AWS credentials, no network),
 * CloudFront signing with a throwaway test key, and the storage configuration rules.
 */
const ORG = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const NOW = 1_800_000_000_000;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const KEY_PAIR_ID = "K2JCJMDEHXQW5F";

function mockOperations() {
  const calls: { op: string; input: unknown }[] = [];
  const objects = new Map<
    string,
    { sizeBytes: number; contentType: string; tags: Record<string, string>; body: Uint8Array }
  >();
  const ops: S3Operations = {
    createPresignedPost: async (input) => {
      calls.push({ op: "createPresignedPost", input });
      return {
        url: "https://bucket.s3.ap-southeast-2.amazonaws.com",
        fields: { key: input.objectName, policy: "p" },
      };
    },
    headObject: async (input) => {
      calls.push({ op: "headObject", input });
      const o = objects.get(input.objectName);
      return o ? { sizeBytes: o.sizeBytes, contentType: o.contentType } : null;
    },
    getObjectTags: async (input) => {
      calls.push({ op: "getObjectTags", input });
      return objects.get(input.objectName)?.tags ?? {};
    },
    getObjectRange: async (input) => {
      calls.push({ op: "getObjectRange", input });
      return objects.get(input.objectName)!.body.subarray(input.start, input.endInclusive + 1);
    },
    putObject: async (input) => {
      calls.push({ op: "putObject", input: { ...input, body: input.body.length } });
      objects.set(input.objectName, {
        sizeBytes: input.body.length,
        contentType: input.contentType,
        tags: input.tags ?? {},
        body: input.body,
      });
    },
    copyObject: async (input) => {
      calls.push({ op: "copyObject", input });
      objects.set(input.to, objects.get(input.from)!);
    },
    deleteObject: async (input) => {
      calls.push({ op: "deleteObject", input });
      objects.delete(input.objectName);
    },
  };
  return { ops, calls, objects };
}

function s3(ops: S3Operations) {
  return new S3FileStorage({
    bucket: "ct-files",
    cloudFrontUrl: "https://files.example.com/",
    operations: ops,
    signer: createCloudFrontSigner({ keyPairId: KEY_PAIR_ID, privateKeyPem: PRIVATE_PEM }),
    now: () => NOW,
  });
}

describe("S3FileStorage (mocked S3 client)", () => {
  it("upload authorization: hashed incoming object, exact type and size, 10 minutes", async () => {
    const { ops, calls } = mockOperations();
    const key = newStorageKey(ORG);
    const auth = await s3(ops).createUploadAuthorization({
      key,
      contentType: "application/pdf",
      sizeBytes: 5000,
    });
    expect(calls).toEqual([
      {
        op: "createPresignedPost",
        input: {
          bucket: "ct-files",
          objectName: objectName("incoming", key),
          contentType: "application/pdf",
          sizeBytes: 5000,
          expiresInSeconds: 600,
        },
      },
    ]);
    expect(auth.expiresAt.getTime()).toBe(NOW + 600_000);
    expect(JSON.stringify(auth)).not.toContain(key);
    expect(JSON.stringify(auth)).not.toContain(ORG);
  });

  it("refuses bad keys, types and sizes before calling S3", async () => {
    const { ops, calls } = mockOperations();
    const storage = s3(ops);
    const key = newStorageKey(ORG);
    await expect(
      storage.createUploadAuthorization({
        key: "../x",
        contentType: "application/pdf",
        sizeBytes: 1,
      }),
    ).rejects.toThrow();
    await expect(
      storage.createUploadAuthorization({ key, contentType: "text/html", sizeBytes: 1 }),
    ).rejects.toThrow();
    await expect(
      storage.createUploadAuthorization({
        key,
        contentType: "application/pdf",
        sizeBytes: 26 * 1024 * 1024,
      }),
    ).rejects.toThrow();
    await expect(storage.head("files", `${ORG}/../../x`)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("put / head (with tags) / readRange / stage + publish / delete", async () => {
    const { ops, calls, objects } = mockOperations();
    const storage = s3(ops);
    const key = newStorageKey(ORG);
    const body = new TextEncoder().encode("%PDF-1.7 ... %%EOF");
    await storage.put("incoming", key, body, {
      contentType: "application/pdf",
      tags: { "ct-status": "clean" },
    });
    expect(await storage.head("incoming", key)).toEqual({
      sizeBytes: body.length,
      contentType: "application/pdf",
      tags: { "ct-status": "clean" },
    });
    expect(new TextDecoder().decode(await storage.readRange("incoming", key, 0, 5))).toBe("%PDF-");
    expect(calls.find((c) => c.op === "getObjectRange")?.input).toMatchObject({
      start: 0,
      endInclusive: 4,
    });

    calls.length = 0;
    const staged = await storage.stageUpload(key, attempt("100"));
    await storage.publishStaged(staged!);
    await storage.deleteStaged(staged!);
    const opNames = calls.map((c) => c.op);
    expect(opNames.filter((o) => o === "copyObject")).toHaveLength(2); // snapshot, then publish
    expect(
      calls.some(
        (c) =>
          c.op === "copyObject" &&
          (c.input as { from: string }).from === objectName("incoming", key) &&
          (c.input as { to: string }).to === objectName("files", key),
      ),
    ).toBe(false); // never incoming -> files directly
    expect(objects.has(objectName("files", key))).toBe(true);
    await storage.delete("files", key);
    expect(await storage.head("files", key)).toBeNull();
  });

  it("download link: CloudFront URL of the hashed object, signed, 5 minutes, no key", async () => {
    const { ops } = mockOperations();
    const key = newStorageKey(ORG);
    const link = await s3(ops).createDownloadLink({
      key,
      fileName: "Résumé.pdf",
      contentType: "application/pdf",
      disposition: "attachment",
    });
    const url = new URL(link.url);
    expect(url.origin).toBe("https://files.example.com");
    expect(url.pathname).toBe(`/${objectName("files", key)}`);
    expect(link.url).not.toContain(key);
    expect(link.url).not.toContain(ORG);
    expect(url.searchParams.get("response-content-type")).toBe("application/pdf");
    expect(url.searchParams.get("response-content-disposition")).toContain("attachment;");
    const exp = Number(url.searchParams.get("Expires"));
    expect(exp).toBe(Math.floor(NOW / 1000) + 300);
    expect(link.expiresAt.getTime()).toBe(NOW + 300_000);
    expect(url.searchParams.get("Key-Pair-Id")).toBe(KEY_PAIR_ID);
  });
});

describe("S3FileStorage staging (verification snapshots)", () => {
  it("snapshots incoming to a unique verifying/ name; publish copies that snapshot to files/", async () => {
    const { ops, calls, objects } = mockOperations();
    const storage = s3(ops);
    const key = newStorageKey(ORG);
    expect(await storage.stageUpload(key, attempt("100"))).toBeNull();
    await storage.put("incoming", key, new TextEncoder().encode("%PDF-x"), {
      contentType: "application/pdf",
    });
    calls.length = 0;
    const a = await storage.stageUpload(key, attempt("101"));
    const b = await storage.stageUpload(key, attempt("102"));
    expect(a!.id).not.toBe(b!.id);
    const copiesTo = calls
      .filter((c) => c.op === "copyObject")
      .map((c) => (c.input as { to: string }).to);
    expect(copiesTo).toHaveLength(2);
    for (const to of copiesTo) {
      expect(to).toMatch(new RegExp("^verifying/[0-9a-f]{64}/[0-9]{1,20}$"));
      expect(to).not.toContain(key);
    }
    expect(new TextDecoder().decode(await storage.readStaged(a!, 0, 5))).toBe("%PDF-");
    calls.length = 0;
    await storage.publishStaged(a!);
    expect(calls).toEqual([
      {
        op: "copyObject",
        input: { bucket: "ct-files", from: copiesTo[0], to: objectName("files", key) },
      },
    ]);
    await storage.deleteStaged(a!);
    expect(objects.has(copiesTo[0])).toBe(false);
    await expect(storage.readStaged({ ...a!, id: "nope" }, 0, 1)).rejects.toThrow();
  });
});

describe("S3FileStorage.closeUploads", () => {
  it("cannot revoke S3 forms: a validated no-op (finalize copies first and checks the copy)", async () => {
    const { ops, calls } = mockOperations();
    const storage = s3(ops);
    const key = newStorageKey(ORG);
    await storage.closeUploads(key);
    expect(await storage.uploadsClosed(key)).toBe(false);
    expect(calls).toEqual([]);
    await expect(storage.closeUploads("../x")).rejects.toThrow();
  });
});

describe("CloudFront signer (canned policy)", () => {
  const signer = createCloudFrontSigner({ keyPairId: KEY_PAIR_ID, privateKeyPem: PRIVATE_PEM });

  it("produces a signature that verifies with the public key over the canned policy", () => {
    const resource = "https://files.example.com/files/abc?response-content-type=application%2Fpdf";
    const expiresAt = new Date(NOW + 300_000);
    const signed = signer.sign(resource, expiresAt);
    expect(
      signed.startsWith(`${resource}&Expires=${Math.floor(expiresAt.getTime() / 1000)}&Signature=`),
    ).toBe(true);
    const signature = new URL(signed).searchParams.get("Signature")!;
    expect(signature).not.toMatch(/[+=/]/); // CloudFront-safe alphabet
    const raw = Buffer.from(
      signature.replace(/-/g, "+").replace(/_/g, "=").replace(/~/g, "/"),
      "base64",
    );
    expect(verify("RSA-SHA1", Buffer.from(cannedPolicy(resource, expiresAt)), publicKey, raw)).toBe(
      true,
    );
    // A different resource or expiry does not verify.
    expect(
      verify("RSA-SHA1", Buffer.from(cannedPolicy(`${resource}x`, expiresAt)), publicKey, raw),
    ).toBe(false);
    expect(
      verify(
        "RSA-SHA1",
        Buffer.from(cannedPolicy(resource, new Date(NOW + 999_000))),
        publicKey,
        raw,
      ),
    ).toBe(false);
  });

  it("uses ? when the URL has no query, and rejects bad key ids and non-RSA keys", () => {
    expect(signer.sign("https://files.example.com/a", new Date(NOW))).toMatch(/\/a\?Expires=/);
    expect(() =>
      createCloudFrontSigner({ keyPairId: "bad id!", privateKeyPem: PRIVATE_PEM }),
    ).toThrow();
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(() => createCloudFrontSigner({ keyPairId: KEY_PAIR_ID, privateKeyPem: ec })).toThrow();
    expect(() =>
      createCloudFrontSigner({ keyPairId: KEY_PAIR_ID, privateKeyPem: "not a key" }),
    ).toThrow();
  });
});

describe("storage configuration", () => {
  afterEach(() => {
    setFileStorageForTests(undefined);
    vi.unstubAllEnvs();
  });
  const S3_ENV = {
    FILE_STORAGE_DRIVER: "s3",
    FILE_STORAGE_S3_BUCKET: "ct-files",
    FILE_STORAGE_S3_REGION: "ap-southeast-2",
    FILE_STORAGE_CLOUDFRONT_URL: "https://files.example.com",
    FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID: KEY_PAIR_ID,
    FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY: PRIVATE_PEM.replace(/\n/g, "\\n"),
  };

  it("not configured -> disabled", () => {
    expect(resolveFileStorage({})).toEqual({ status: "disabled" });
    expect(resolveFileStorage({ FILE_STORAGE_DRIVER: "  " })).toEqual({ status: "disabled" });
  });

  it("unknown driver -> misconfigured", () => {
    expect(resolveFileStorage({ FILE_STORAGE_DRIVER: "ftp" })).toEqual({
      status: "misconfigured",
      problems: ["FILE_STORAGE_DRIVER must be local or s3"],
    });
  });

  it("local: needs a 32+ character secret, refuses public/ and production; never echoes values", () => {
    const short = resolveFileStorage({
      FILE_STORAGE_DRIVER: "local",
      FILE_STORAGE_SIGNING_SECRET: "tooshort-secret",
    });
    expect(short.status).toBe("misconfigured");
    expect(JSON.stringify(short)).not.toContain("tooshort-secret");
    expect(
      resolveFileStorage({
        FILE_STORAGE_DRIVER: "local",
        FILE_STORAGE_SIGNING_SECRET: "x".repeat(32),
        FILE_STORAGE_LOCAL_DIR: "public/files",
      }).status,
    ).toBe("misconfigured");
    expect(
      resolveFileStorage({
        FILE_STORAGE_DRIVER: "local",
        FILE_STORAGE_SIGNING_SECRET: "x".repeat(32),
        NODE_ENV: "production",
      }),
    ).toEqual({
      status: "misconfigured",
      problems: ["FILE_STORAGE_DRIVER=local is not allowed in production"],
    });
    const ok = resolveFileStorage({
      FILE_STORAGE_DRIVER: "local",
      FILE_STORAGE_SIGNING_SECRET: "x".repeat(32),
    });
    expect(ok.status).toBe("ready");
    expect(ok.status === "ready" && ok.storage.driver).toBe("local");
  });

  it("s3: every missing setting is named (values never shown); NEVER falls back to local", () => {
    const missing = resolveFileStorage({
      FILE_STORAGE_DRIVER: "s3",
      FILE_STORAGE_SIGNING_SECRET: "x".repeat(40),
    });
    expect(missing.status).toBe("misconfigured");
    expect(missing.status === "misconfigured" && missing.problems).toHaveLength(4);
    const badKey = resolveFileStorage({
      ...S3_ENV,
      FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY: "-----BEGIN secret-value",
    });
    expect(badKey.status).toBe("misconfigured");
    expect(JSON.stringify(badKey)).not.toContain("secret-value");
    expect(
      resolveFileStorage({ ...S3_ENV, FILE_STORAGE_CLOUDFRONT_URL: "http://files.example.com" })
        .status,
    ).toBe("misconfigured");
  });

  it("s3 fully configured: the real AWS SDK adapter by default (Stage 12.10); no adapter -> unavailable, never local", () => {
    // Building the SDK client makes no network call.
    const real = resolveFileStorage(S3_ENV);
    expect(real.status === "ready" && real.storage.driver).toBe("s3");
    expect(resolveFileStorage(S3_ENV, { s3Operations: null })).toEqual({
      status: "unavailable",
      reason: "No S3 adapter was provided",
    });
    const ready = resolveFileStorage(S3_ENV, { s3Operations: mockOperations().ops });
    expect(ready.status === "ready" && ready.storage.driver).toBe("s3");
  });

  it("getFileStorage: null unless ready", () => {
    vi.stubEnv("FILE_STORAGE_DRIVER", "s3");
    setFileStorageForTests(undefined);
    expect(getFileStorage()).toBeNull();
    vi.stubEnv("FILE_STORAGE_DRIVER", "");
    setFileStorageForTests(undefined);
    expect(getFileStorage()).toBeNull();
  });
});

/** A staging attempt (claim token + what the database expects). */
function attempt(id: string) {
  return {
    id,
    materialId: "0b7c3e1a-1111-4111-8111-111111111111",
    expectedSize: 0,
    expectedType: "application/pdf",
  };
}
