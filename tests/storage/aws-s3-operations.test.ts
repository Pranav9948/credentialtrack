import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
} from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { createAwsProcessorS3 } from "@/lambda/aws-processor-s3";
import {
  createAwsS3Operations,
  isMissingObjectError,
  taggingHeader,
} from "@/server/storage/aws-s3-operations";

/**
 * Stage 12.10: the AWS SDK adapters with a fake client (NO AWS calls). Each test checks the exact
 * command the adapter sends and how answers / errors are mapped.
 */
type Sent = {
  command: { constructor: { name: string }; input: Record<string, unknown> };
  options?: unknown;
};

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
const httpError = (name: string, status: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const body = (bytes: number[]) => ({ transformToByteArray: async () => new Uint8Array(bytes) });

describe("S3 adapter (web app and export Lambda)", () => {
  it("headObject: size, type and ETag; missing (404 / 403 without ListBucket) -> null; other errors thrown", async () => {
    const ok = fakeClient(() => ({ ContentLength: 12, ContentType: "text/csv", ETag: '"abc"' }));
    const signal = AbortSignal.timeout(5_000);
    expect(
      await createAwsS3Operations(ok.client).headObject({
        bucket: "b",
        objectName: "exports/x",
        signal,
      }),
    ).toEqual({ sizeBytes: 12, contentType: "text/csv", eTag: '"abc"' });
    expect(ok.sent[0].command).toBeInstanceOf(HeadObjectCommand);
    expect(ok.sent[0].command.input).toEqual({ Bucket: "b", Key: "exports/x" });
    expect(ok.sent[0].options).toEqual({ abortSignal: signal });

    for (const error of [
      httpError("NotFound", 404),
      httpError("Forbidden", 403),
      httpError("NoSuchKey", 404),
    ]) {
      const missing = fakeClient(() => error);
      expect(
        await createAwsS3Operations(missing.client).headObject({ bucket: "b", objectName: "x" }),
      ).toBeNull();
    }
    const broken = fakeClient(() => httpError("InternalError", 500));
    await expect(
      createAwsS3Operations(broken.client).headObject({ bucket: "b", objectName: "x" }),
    ).rejects.toThrow("InternalError");
    const timeout = fakeClient(() => Object.assign(new Error("t"), { name: "TimeoutError" }));
    await expect(
      createAwsS3Operations(timeout.client).headObject({ bucket: "b", objectName: "x" }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(isMissingObjectError(null)).toBe(false);
    expect(isMissingObjectError(httpError("SlowDown", 503))).toBe(false);
  });

  it("put (with tags), byte range, tags, delete (with signal) and copy send exactly the expected commands", async () => {
    const { client, sent } = fakeClient((c) =>
      c instanceof GetObjectCommand
        ? { Body: body([1, 2, 3]) }
        : c instanceof GetObjectTaggingCommand
          ? { TagSet: [{ Key: "ct-status", Value: "clean" }] }
          : {},
    );
    const ops = createAwsS3Operations(client);
    await ops.putObject({
      bucket: "b",
      objectName: "files/n",
      body: new Uint8Array([9, 9]),
      contentType: "application/pdf",
      tags: { "ct-status": "clean", "ct-sha256": "ab" },
    });
    await ops.putObject({
      bucket: "b",
      objectName: "exports/n",
      body: new Uint8Array(1),
      contentType: "text/csv",
    });
    expect(
      await ops.getObjectRange({ bucket: "b", objectName: "files/n", start: 0, endInclusive: 9 }),
    ).toEqual(new Uint8Array([1, 2, 3]));
    expect(await ops.getObjectTags({ bucket: "b", objectName: "files/n" })).toEqual({
      "ct-status": "clean",
    });
    const signal = AbortSignal.timeout(5_000);
    await ops.deleteObject({ bucket: "b", objectName: "exports/n", signal });
    await ops.copyObject({ bucket: "b", from: "verifying/a/1", to: "files/a" });
    await ops.copyObject({
      bucket: "b",
      from: "incoming/a",
      to: "verifying/a/1",
      metadata: { "ct-material": "m" },
      contentType: "image/png",
    });

    expect(sent.map((s) => s.command.constructor.name)).toEqual([
      PutObjectCommand.name,
      PutObjectCommand.name,
      GetObjectCommand.name,
      GetObjectTaggingCommand.name,
      DeleteObjectCommand.name,
      CopyObjectCommand.name,
      CopyObjectCommand.name,
    ]);
    expect(sent[0].command.input).toMatchObject({
      Bucket: "b",
      Key: "files/n",
      ContentType: "application/pdf",
      ContentLength: 2,
      Tagging: "ct-status=clean&ct-sha256=ab",
    });
    expect(sent[1].command.input).not.toHaveProperty("Tagging");
    expect(sent[2].command.input).toMatchObject({ Range: "bytes=0-9" });
    expect(sent[4].options).toEqual({ abortSignal: signal });
    // Publishing a snapshot: metadata AND tags copied (S3 default).
    expect(sent[5].command.input).toEqual({
      Bucket: "b",
      Key: "files/a",
      CopySource: "b/verifying/a/1",
    });
    // Creating a snapshot: metadata replaced.
    expect(sent[6].command.input).toMatchObject({
      MetadataDirective: "REPLACE",
      Metadata: { "ct-material": "m" },
      ContentType: "image/png",
    });
    expect(taggingHeader({ a: "x y", b: "1&2" })).toBe("a=x+y&b=1%262");
  });

  it("presigned upload form: exactly this object, this type and exactly this size", async () => {
    let seen: Record<string, unknown> | undefined;
    const ops = createAwsS3Operations(
      { send: async () => ({}) } as never,
      (async (_client: unknown, input: Record<string, unknown>) => {
        seen = input;
        return { url: "https://b.s3.amazonaws.com/", fields: { key: "incoming/x" } };
      }) as never,
    );
    expect(
      await ops.createPresignedPost({
        bucket: "b",
        objectName: "incoming/x",
        contentType: "application/pdf",
        sizeBytes: 1234,
        expiresInSeconds: 600,
      }),
    ).toEqual({ url: "https://b.s3.amazonaws.com/", fields: { key: "incoming/x" } });
    expect(seen).toEqual({
      Bucket: "b",
      Key: "incoming/x",
      Conditions: [
        ["eq", "$key", "incoming/x"],
        ["eq", "$Content-Type", "application/pdf"],
        ["content-length-range", 1234, 1234],
      ],
      Fields: { "Content-Type": "application/pdf" },
      Expires: 600,
    });
  });
});

describe("file-processor S3 adapter (verifying/ snapshots only)", () => {
  it("head with metadata, whole object, tags; missing -> null; tags written as a set", async () => {
    const { client, sent } = fakeClient((c) =>
      c instanceof HeadObjectCommand
        ? { ContentLength: 3, ETag: '"e1"', Metadata: { "ct-material": "m" } }
        : c instanceof GetObjectCommand
          ? { Body: body([7, 8, 9]) }
          : c instanceof GetObjectTaggingCommand
            ? { TagSet: [] }
            : {},
    );
    const s3 = createAwsProcessorS3(client);
    const target = { bucket: "b", objectName: "verifying/h/1" };
    expect(await s3.headObject(target)).toEqual({
      sizeBytes: 3,
      eTag: '"e1"',
      metadata: { "ct-material": "m" },
    });
    expect(await s3.getObject(target)).toEqual(new Uint8Array([7, 8, 9]));
    expect(await s3.getObjectTags(target)).toEqual({});
    await s3.putObjectTags({ ...target, tags: { "ct-status": "rejected", "ct-reason": "type" } });
    expect(sent.at(-1)!.command).toBeInstanceOf(PutObjectTaggingCommand);
    expect(sent.at(-1)!.command.input).toEqual({
      Bucket: "b",
      Key: "verifying/h/1",
      Tagging: {
        TagSet: [
          { Key: "ct-status", Value: "rejected" },
          { Key: "ct-reason", Value: "type" },
        ],
      },
    });
    const gone = createAwsProcessorS3(fakeClient(() => httpError("Forbidden", 403)).client);
    expect(await gone.headObject(target)).toBeNull();
    expect(await gone.getObject(target)).toBeNull();
    const down = createAwsProcessorS3(
      fakeClient(() => httpError("ServiceUnavailable", 503)).client,
    );
    await expect(down.getObject(target)).rejects.toThrow("ServiceUnavailable");
  });
});
