import "server-only";
import { createHash } from "node:crypto";
import { PROCESSING_TAGS, SNAPSHOT_METADATA } from "@/lib/processing-tags";
import type { CloudFrontSigner } from "./cloudfront";
import {
  ATTEMPT_ID_PATTERN,
  linkLifetimeSeconds,
  type LinkLifetime,
  UPLOAD_AUTHORIZATION_SECONDS,
  abortable,
  checkTypeAndSize,
  contentDisposition,
  downloadLinkExpiry,
  type Disposition,
  type HeadOptions,
  type StorageCallOptions,
  type DownloadLink,
  type FileStorage,
  type ProcessingResult,
  type StagedUpload,
  type StagingAttempt,
  type StoredObject,
  type UploadAuthorization,
} from "./file-storage";
import {
  assertDownloadArea,
  assertStorageKey,
  objectName,
  type DownloadArea,
  type StorageArea,
} from "./keys";

/**
 * Production storage (Stage 9.3): a PRIVATE S3 bucket (no public access; read only through
 * CloudFront with Origin Access Control - Stage 9.8 infrastructure) and CloudFront signed URLs.
 *
 * Object names are one-way hashes of the internal key per area (./keys.ts objectName), so the
 * upload form and the download URL never contain the storage key.
 *
 * All AWS calls go through the small S3Operations interface below. The real implementation wraps
 * @aws-sdk/client-s3 and @aws-sdk/s3-presigned-post - NOT INSTALLED YET (waiting for package
 * approval), so S3 mode reports "unavailable" until it is added (./config.ts). Credentials come
 * from the ECS task role at runtime; they are never configured or handled here.
 */
export interface S3Operations {
  /**
   * A presigned POST form for ONE object, which must enforce: this exact object name, this exact
   * Content-Type, a content-length-range of exactly [sizeBytes, sizeBytes], and the expiry.
   */
  createPresignedPost(input: {
    bucket: string;
    objectName: string;
    contentType: string;
    sizeBytes: number;
    expiresInSeconds: number;
  }): Promise<{ url: string; fields: Record<string, string> }>;
  /**
   * `signal` (Stage 12.9, optional): the implementation must pass it to the SDK call
   * (`client.send(command, { abortSignal: signal })`) so a timed-out request is cancelled.
   */
  headObject(input: {
    bucket: string;
    objectName: string;
    signal?: AbortSignal;
  }): Promise<{ sizeBytes: number; contentType: string | null; eTag?: string | null } | null>;
  getObjectTags(input: {
    bucket: string;
    objectName: string;
    signal?: AbortSignal;
  }): Promise<Record<string, string>>;
  /** Bytes [start, endInclusive]. */
  getObjectRange(input: {
    bucket: string;
    objectName: string;
    start: number;
    endInclusive: number;
  }): Promise<Uint8Array>;
  putObject(input: {
    bucket: string;
    objectName: string;
    body: Uint8Array;
    contentType: string;
    tags?: Record<string, string>;
  }): Promise<void>;
  /**
   * Server-side copy. Without `metadata`: metadata AND tags are copied (S3 default) - used to
   * publish a snapshot, so the processor's clean tags travel to the final object. With `metadata`
   * (+ contentType): the metadata is REPLACED - used to create a snapshot.
   */
  copyObject(input: {
    bucket: string;
    from: string;
    to: string;
    metadata?: Record<string, string>;
    contentType?: string;
  }): Promise<void>;
  /** Must not fail when the object does not exist (S3 behaves that way). `signal` as headObject. */
  deleteObject(input: { bucket: string; objectName: string; signal?: AbortSignal }): Promise<void>;
}

export class S3FileStorage implements FileStorage {
  readonly driver = "s3" as const;
  private readonly cdnBase: string;

  constructor(
    private readonly options: {
      bucket: string;
      /** https://files.example.com - the files CloudFront distribution (with `signer`). */
      cloudFrontUrl?: string;
      operations: S3Operations;
      /** Absent in processes that never issue download links (the export Lambda). */
      signer?: CloudFrontSigner;
      now?: () => number;
    },
  ) {
    this.cdnBase = (options.cloudFrontUrl ?? "").replace(/\/+$/, "");
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  async createUploadAuthorization(input: {
    key: string;
    contentType: string;
    sizeBytes: number;
  }): Promise<UploadAuthorization> {
    assertStorageKey(input.key);
    checkTypeAndSize(input.contentType, input.sizeBytes);
    const expiresAt = new Date(this.now() + UPLOAD_AUTHORIZATION_SECONDS * 1000);
    const form = await this.options.operations.createPresignedPost({
      bucket: this.options.bucket,
      objectName: objectName("incoming", input.key),
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      expiresInSeconds: UPLOAD_AUTHORIZATION_SECONDS,
    });
    return { method: "POST", url: form.url, fields: form.fields, expiresAt };
  }

  async put(
    area: StorageArea,
    key: string,
    body: Uint8Array,
    options: { contentType: string; tags?: Record<string, string> },
  ): Promise<void> {
    await this.options.operations.putObject({
      bucket: this.options.bucket,
      objectName: objectName(area, key),
      body,
      contentType: options.contentType,
      tags: options.tags,
    });
  }

  async head(
    area: StorageArea,
    key: string,
    options: HeadOptions = {},
  ): Promise<StoredObject | null> {
    const { signal } = options;
    const target = { bucket: this.options.bucket, objectName: objectName(area, key) };
    // The signal is handed to the SDK (cancels the request) AND raced here (bounds the call even
    // if an implementation ignores it).
    return abortable(signal, async () => {
      const info = await this.options.operations.headObject(
        signal ? { ...target, signal } : target,
      );
      if (!info) return null;
      const tags =
        options.tags === false
          ? {}
          : await this.options.operations.getObjectTags(signal ? { ...target, signal } : target);
      return { sizeBytes: info.sizeBytes, contentType: info.contentType, tags };
    });
  }

  async readRange(area: StorageArea, key: string, start: number, end: number): Promise<Uint8Array> {
    const name = objectName(area, key);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      return new Uint8Array(0);
    }
    return this.options.operations.getObjectRange({
      bucket: this.options.bucket,
      objectName: name,
      start,
      endInclusive: end - 1,
    });
  }

  async delete(area: StorageArea, key: string, options: StorageCallOptions = {}): Promise<void> {
    const { signal } = options;
    const target = { bucket: this.options.bucket, objectName: objectName(area, key) };
    await abortable(signal, () =>
      this.options.operations.deleteObject(signal ? { ...target, signal } : target),
    );
  }

  /**
   * S3 POST forms cannot be revoked (they expire after 10 minutes). Safe because finalize copies
   * the upload to "files" FIRST and validates that copy, which no form can write; anything that
   * lands in "incoming" later is never served and expires through the bucket lifecycle rule.
   */
  async closeUploads(key: string): Promise<void> {
    assertStorageKey(key);
  }

  /**
   * verifying/<hash of key>/<claim token>: one name per processing claim that no POST form can
   * target. The bucket notifies the file-processing Lambda for this prefix (Stage 9.8).
   */
  private stagedName(staged: Pick<StagedUpload, "key" | "id">): string {
    assertStorageKey(staged.key);
    if (!ATTEMPT_ID_PATTERN.test(staged.id)) throw new Error("Invalid staged upload");
    const hash = createHash("sha256")
      .update(`credentialtrack:verifying:${staged.key}`)
      .digest("hex");
    return `verifying/${hash}/${staged.id}`;
  }

  /** The processor checks snapshots asynchronously; finalize waits for its result. */
  readonly externalProcessing = true;

  async stageUpload(key: string, attempt: StagingAttempt): Promise<StagedUpload | null> {
    const from = objectName("incoming", key);
    const ops = this.options.operations;
    const bucket = this.options.bucket;
    if (!(await ops.headObject({ bucket, objectName: from }))) return null;
    const to = this.stagedName({ key, id: attempt.id });
    try {
      // Server-side, atomic: one version of incoming. The metadata tells the processor what the
      // DATABASE expects (never the browser's claims).
      await ops.copyObject({
        bucket,
        from,
        to,
        contentType: attempt.expectedType,
        metadata: {
          [SNAPSHOT_METADATA.material]: attempt.materialId,
          [SNAPSHOT_METADATA.expectedSize]: String(attempt.expectedSize),
          [SNAPSHOT_METADATA.expectedType]: attempt.expectedType,
        },
      });
    } catch {
      return null; // incoming removed meanwhile
    }
    return this.findStaged(key, attempt.id);
  }

  async findStaged(key: string, attemptId: string): Promise<StagedUpload | null> {
    const name = this.stagedName({ key, id: attemptId });
    const info = await this.options.operations.headObject({
      bucket: this.options.bucket,
      objectName: name,
    });
    if (!info) return null;
    return {
      key,
      id: attemptId,
      sizeBytes: info.sizeBytes,
      contentType: info.contentType,
      eTag: info.eTag ? info.eTag.replace(/^"|"$/g, "") : null,
    };
  }

  async processingResult(staged: StagedUpload): Promise<ProcessingResult | null> {
    const tags = await this.options.operations.getObjectTags({
      bucket: this.options.bucket,
      objectName: this.stagedName(staged),
    });
    const status = tags[PROCESSING_TAGS.status];
    const eTag = tags[PROCESSING_TAGS.etag] ?? "";
    if (status === "clean") {
      return {
        status,
        sha256: tags[PROCESSING_TAGS.sha256] ?? "",
        eTag,
        materialId: tags[PROCESSING_TAGS.material] ?? "",
      };
    }
    if (status === "rejected") {
      return {
        status,
        reason: tags[PROCESSING_TAGS.reason] ?? "",
        eTag,
        materialId: tags[PROCESSING_TAGS.material] ?? null,
      };
    }
    return null; // not processed yet
  }

  async readStaged(staged: StagedUpload, start: number, end: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      return new Uint8Array(0);
    }
    return this.options.operations.getObjectRange({
      bucket: this.options.bucket,
      objectName: this.stagedName(staged),
      start,
      endInclusive: end - 1,
    });
  }

  async publishStaged(staged: StagedUpload): Promise<void> {
    await this.options.operations.copyObject({
      bucket: this.options.bucket,
      from: this.stagedName(staged),
      to: objectName("files", staged.key),
    });
  }

  async deleteStaged(staged: StagedUpload): Promise<void> {
    await this.options.operations.deleteObject({
      bucket: this.options.bucket,
      objectName: this.stagedName(staged),
    });
  }

  async uploadsClosed(key: string): Promise<boolean> {
    assertStorageKey(key);
    return false;
  }

  async createDownloadLink(input: {
    key: string;
    fileName: string;
    contentType: string;
    disposition: Disposition;
    notAfter?: Date;
    lifetime?: LinkLifetime;
    area?: DownloadArea;
  }): Promise<DownloadLink> {
    const signer = this.options.signer;
    // Processes without the signing key (the export Lambda) never issue links.
    if (!signer || !this.cdnBase) {
      throw new Error("Download links cannot be issued by this process");
    }
    const area = input.area ?? "files";
    assertDownloadArea(area);
    const name = objectName(area, input.key);
    const expiresAt =
      input.notAfter === undefined
        ? new Date(this.now() + linkLifetimeSeconds(input.lifetime) * 1000)
        : downloadLinkExpiry(this.now(), input.notAfter);
    // S3 response overrides, forwarded by CloudFront (part of the signed resource).
    const query = new URLSearchParams({
      "response-content-disposition": contentDisposition(input.fileName, input.disposition),
      "response-content-type": input.contentType,
    });
    const url = `${this.cdnBase}/${name}?${query.toString()}`;
    return { url: signer.sign(url, expiresAt), expiresAt };
  }
}
