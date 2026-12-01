import { generateKeyPairSync } from "node:crypto";
import { handleEvent, type ProcessorS3 } from "@/lambda/file-processor";
import { createCloudFrontSigner } from "@/server/storage/cloudfront";
import { S3FileStorage, type S3Operations } from "@/server/storage/s3";

/**
 * An in-memory S3 bucket for tests (Stage 9.7). Implements BOTH the app's S3Operations and the
 * Lambda's ProcessorS3 over the same objects, with S3's copy semantics (tags and metadata copied
 * unless metadata is replaced). Optionally runs the REAL Lambda logic whenever an object appears
 * under verifying/ - like the bucket notification in production. No network, no AWS.
 */
export interface FakeObject {
  body: Uint8Array;
  contentType: string;
  eTag: string;
  metadata: Record<string, string>;
  tags: Record<string, string>;
}

let etagCounter = 0;
const newETag = () => `etag-${++etagCounter}`;

export function createFakeS3(options: { lambda?: "auto" | "manual"; bucket?: string } = {}) {
  const bucket = options.bucket ?? "ct-files";
  const objects = new Map<string, FakeObject>();
  const copies: { from: string; to: string }[] = [];
  /** Snapshot names that were created (the notifications Lambda would receive). */
  const notifications: string[] = [];
  /** One-shot hooks run inside getObjectRange (to interleave actions during app verification). */
  const readHooks: (() => Promise<void>)[] = [];
  let failNextGet = 0;
  const logs: { level: string; message: string }[] = [];
  const log = {
    info: (_f: Record<string, unknown>, message: string) => logs.push({ level: "info", message }),
    warn: (_f: Record<string, unknown>, message: string) => logs.push({ level: "warn", message }),
  };

  const processor: ProcessorS3 = {
    headObject: async ({ objectName }) => {
      const o = objects.get(objectName);
      return o
        ? { sizeBytes: o.body.length, eTag: `"${o.eTag}"`, metadata: { ...o.metadata } }
        : null;
    },
    getObject: async ({ objectName }) => {
      if (failNextGet > 0) {
        failNextGet--;
        throw Object.assign(new Error("SlowDown"), { name: "SlowDown" });
      }
      return objects.get(objectName)?.body.slice() ?? null;
    },
    getObjectTags: async ({ objectName }) => ({ ...(objects.get(objectName)?.tags ?? {}) }),
    putObjectTags: async ({ objectName, tags }) => {
      const o = objects.get(objectName);
      if (!o) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
      o.tags = { ...tags };
    },
  };

  /** Runs the Lambda for a snapshot, as the S3 notification would. */
  const runLambda = (objectName: string) =>
    handleEvent(
      {
        Records: [
          {
            eventSource: "aws:s3",
            eventName: "ObjectCreated:Copy",
            s3: {
              bucket: { name: bucket },
              object: { key: objectName, eTag: objects.get(objectName)?.eTag },
            },
          },
        ],
      },
      processor,
      log,
    );

  const ops: S3Operations = {
    createPresignedPost: async (i) => ({
      url: "https://s3.example",
      fields: { key: i.objectName },
    }),
    headObject: async ({ objectName }) => {
      const o = objects.get(objectName);
      return o
        ? { sizeBytes: o.body.length, contentType: o.contentType, eTag: `"${o.eTag}"` }
        : null;
    },
    getObjectTags: async ({ objectName }) => ({ ...(objects.get(objectName)?.tags ?? {}) }),
    getObjectRange: async ({ objectName, start, endInclusive }) => {
      const hook = readHooks.shift();
      if (hook) await hook();
      const o = objects.get(objectName);
      if (!o) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
      return o.body.slice(start, endInclusive + 1);
    },
    putObject: async ({ objectName, body, contentType, tags }) => {
      objects.set(objectName, {
        body: body.slice(),
        contentType,
        eTag: newETag(),
        metadata: {},
        tags: { ...(tags ?? {}) },
      });
    },
    copyObject: async ({ from, to, metadata, contentType }) => {
      const source = objects.get(from);
      if (!source) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
      copies.push({ from, to });
      objects.set(to, {
        body: source.body.slice(),
        contentType: metadata ? (contentType ?? source.contentType) : source.contentType,
        eTag: newETag(),
        // S3 CopyObject: metadata REPLACE when given; tags copied by default.
        metadata: metadata ? { ...metadata } : { ...source.metadata },
        tags: metadata ? {} : { ...source.tags },
      });
      if (to.startsWith("verifying/")) {
        notifications.push(to);
        if (options.lambda === "auto") await runLambda(to);
      }
    },
    deleteObject: async ({ objectName }) => void objects.delete(objectName),
  };

  const storage = new S3FileStorage({
    bucket,
    cloudFrontUrl: "https://files.example.com",
    operations: ops,
    signer: createCloudFrontSigner({
      keyPairId: "K2JCJMDEHXQW5F",
      privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString(),
    }),
  });

  return {
    storage,
    bucket,
    objects,
    copies,
    notifications,
    readHooks,
    logs,
    processor,
    runLambda,
    /** The next N Lambda reads fail with a temporary error. */
    failNextLambdaReads: (n: number) => {
      failNextGet = n;
    },
  };
}
