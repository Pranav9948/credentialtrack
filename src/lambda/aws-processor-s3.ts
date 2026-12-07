import {
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { ProcessorS3 } from "./file-processor";

/**
 * The real S3 calls of the file-processing Lambda (Stage 9.7 logic, wired in Stage 12.10). Its
 * role may only read `verifying/*` and its tags, and write those tags - nothing else. A missing
 * object (404, or 403 because the role has no s3:ListBucket) is `null`; other errors are thrown
 * so Lambda retries the event.
 */
type Send = Pick<S3Client, "send">;

function isMissing(error: unknown): boolean {
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  if (!e || typeof e !== "object") return false;
  if (e.name === "NotFound" || e.name === "NoSuchKey") return true;
  const status = e.$metadata?.httpStatusCode;
  return status === 404 || status === 403;
}

export function createAwsProcessorS3(client: Send): ProcessorS3 {
  return {
    async headObject({ bucket, objectName }) {
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: objectName }));
        return {
          sizeBytes: Number(r.ContentLength ?? 0),
          eTag: r.ETag ?? "",
          metadata: { ...(r.Metadata ?? {}) },
        };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async getObject({ bucket, objectName }) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: objectName }));
        return r.Body ? await r.Body.transformToByteArray() : new Uint8Array(0);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async getObjectTags({ bucket, objectName }) {
      const r = await client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: objectName }));
      const tags: Record<string, string> = {};
      for (const t of r.TagSet ?? []) if (t.Key) tags[t.Key] = t.Value ?? "";
      return tags;
    },
    async putObjectTags({ bucket, objectName, tags }) {
      await client.send(
        new PutObjectTaggingCommand({
          Bucket: bucket,
          Key: objectName,
          Tagging: { TagSet: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) },
        }),
      );
    },
  };
}
