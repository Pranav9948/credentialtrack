import "server-only";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import type { S3Operations } from "./s3";

/**
 * The real S3Operations (Stage 12.10): AWS SDK v3. Credentials come from the runtime (the ECS
 * task role or the Lambda execution role) - never configured here.
 *
 * MISSING OBJECTS: the roles get no s3:ListBucket (least privilege), so S3 answers 403 instead
 * of 404 for an object that does not exist. headObject treats 404 AND 403 as "no such object"
 * (null). Every other failure is thrown.
 *
 * `signal` (when given) goes to the SDK as `abortSignal`, so a timed-out request is cancelled.
 */
export type S3Send = Pick<S3Client, "send">;

/** What a missing object looks like in the SDK: NotFound / NoSuchKey, or HTTP 403 / 404. */
export function isMissingObjectError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (e.name === "NotFound" || e.name === "NoSuchKey") return true;
  const status = e.$metadata?.httpStatusCode;
  return status === 404 || status === 403;
}

/** "a=b&c=d" for S3's x-amz-tagging header (values are short codes, URL-encoded). */
export function taggingHeader(tags: Record<string, string>): string {
  return new URLSearchParams(tags).toString();
}

const abortable = (signal?: AbortSignal) => (signal ? { abortSignal: signal } : undefined);

export function createAwsS3Operations(
  client: S3Send,
  presign: typeof createPresignedPost = createPresignedPost,
): S3Operations {
  return {
    async createPresignedPost({ bucket, objectName, contentType, sizeBytes, expiresInSeconds }) {
      const form = await presign(client as S3Client, {
        Bucket: bucket,
        Key: objectName,
        // Exactly this object, this type, exactly this many bytes.
        Conditions: [
          ["eq", "$key", objectName],
          ["eq", "$Content-Type", contentType],
          ["content-length-range", sizeBytes, sizeBytes],
        ],
        Fields: { "Content-Type": contentType },
        Expires: expiresInSeconds,
      });
      return { url: form.url, fields: form.fields };
    },

    async headObject({ bucket, objectName, signal }) {
      try {
        const r = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: objectName }),
          abortable(signal),
        );
        return {
          sizeBytes: Number(r.ContentLength ?? 0),
          contentType: r.ContentType ?? null,
          eTag: r.ETag ?? null,
        };
      } catch (error) {
        if (isMissingObjectError(error)) return null;
        throw error;
      }
    },

    async getObjectTags({ bucket, objectName, signal }) {
      const r = await client.send(
        new GetObjectTaggingCommand({ Bucket: bucket, Key: objectName }),
        abortable(signal),
      );
      const tags: Record<string, string> = {};
      for (const t of r.TagSet ?? []) if (t.Key) tags[t.Key] = t.Value ?? "";
      return tags;
    },

    async getObjectRange({ bucket, objectName, start, endInclusive }) {
      const r = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: objectName,
          Range: `bytes=${start}-${endInclusive}`,
        }),
      );
      if (!r.Body) return new Uint8Array(0);
      return r.Body.transformToByteArray();
    },

    async putObject({ bucket, objectName, body, contentType, tags }) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: objectName,
          Body: body,
          ContentType: contentType,
          ContentLength: body.byteLength,
          ...(tags && Object.keys(tags).length > 0 ? { Tagging: taggingHeader(tags) } : {}),
        }),
      );
    },

    async copyObject({ bucket, from, to, metadata, contentType }) {
      await client.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: to,
          // Object names are "<area>/<hex>[/<digits>]": nothing to escape.
          CopySource: `${bucket}/${from}`,
          ...(metadata
            ? { MetadataDirective: "REPLACE", Metadata: metadata, ContentType: contentType }
            : {}),
        }),
      );
    },

    async deleteObject({ bucket, objectName, signal }) {
      // S3 does not fail for a missing object (idempotent).
      await client.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: objectName }),
        abortable(signal),
      );
    },
  };
}

/** The adapter over a new S3 client for `region` (one per process). */
export function defaultAwsS3Operations(region: string): S3Operations {
  return createAwsS3Operations(new S3Client({ region }));
}
