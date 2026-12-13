import { createHash } from "node:crypto";
import {
  FILE_TYPES,
  MAX_FILE_BYTES,
  kindForMimeType,
  validateFileContent,
} from "../lib/file-rules";
import { PROCESSING_TAGS, SNAPSHOT_METADATA } from "../lib/processing-tags";

/**
 * Asynchronous file processing (Stage 9.7) - the AWS Lambda function's logic.
 *
 * WHAT it processes: only the immutable verification SNAPSHOTS the app creates when it claims a
 * material for checking: `verifying/<hash of key>/<claim token>` (src/server/storage/s3.ts).
 * Never "incoming/" (changeable by a replayed upload form) and never "files/" (published).
 *
 * TRIGGER: the bucket's ObjectCreated notification for the `verifying/` prefix (Stage 9.8), or a
 * direct event { materialId, bucket, objectName, eTag }. The exact object is the key + ETag from
 * the event; the material id and the database's expected size and type are object metadata the
 * app wrote when it created the snapshot (not the browser's file name or MIME type).
 *
 * RESULT: tags on that same snapshot - written only AFTER the checks and the SHA-256 are done:
 *   ct-status   "clean" | "rejected"
 *   ct-sha256   hex SHA-256 of exactly the bytes checked        (clean only)
 *   ct-reason   short code why it was rejected                  (rejected only)
 *   ct-etag     the ETag of the object version that was checked
 *   ct-material the material id (consistency check by the app)
 * When the app publishes the snapshot, S3's copy carries these tags to the final object.
 *
 * Lambda has NO database access and never publishes: a material only becomes available through
 * the app's finalize, which re-checks the bytes, requires a matching clean result, and decides
 * in one transaction with the claim-token check. Duplicate events and retries are harmless: a
 * snapshot never changes, the result is deterministic, and an existing result for the same ETag
 * is left alone. Temporary S3 errors are thrown (Lambda retries); permanent problems are logged
 * and skipped.
 */

export const TAG = PROCESSING_TAGS;
export const META = SNAPSHOT_METADATA;
export const SNAPSHOT_PREFIX = "verifying/";

/** The S3 calls the processor needs (stubbed in tests; the AWS SDK adapter wraps the real ones). */
export interface ProcessorS3 {
  headObject(input: { bucket: string; objectName: string }): Promise<{
    sizeBytes: number;
    eTag: string;
    metadata: Record<string, string>;
  } | null>;
  getObject(input: { bucket: string; objectName: string }): Promise<Uint8Array | null>;
  getObjectTags(input: { bucket: string; objectName: string }): Promise<Record<string, string>>;
  putObjectTags(input: {
    bucket: string;
    objectName: string;
    tags: Record<string, string>;
  }): Promise<void>;
}

export interface ProcessingRequest {
  bucket: string;
  objectName: string;
  /** From the event, if it has one: only THIS object version may be checked. */
  eTag: string | null;
}

export type ProcessingOutcome =
  | { kind: "clean"; objectName: string; sha256: string }
  | { kind: "rejected"; objectName: string; reason: string }
  | { kind: "duplicate"; objectName: string }
  | { kind: "skipped"; objectName: string | null; reason: string };

export interface Logger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

const SNAPSHOT_NAME = /^verifying\/[0-9a-f]{64}\/[0-9]{1,20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const normalizeETag = (e: string) => e.replace(/^"|"$/g, "");

/**
 * Turns a Lambda event into processing requests. Accepts S3 ObjectCreated notifications and the
 * direct form. Anything else (or a record outside verifying/) becomes a "skipped" outcome.
 */
export function parseEvent(event: unknown): { requests: ProcessingRequest[]; skipped: string[] } {
  const requests: ProcessingRequest[] = [];
  const skipped: string[] = [];
  const add = (bucket: unknown, objectName: unknown, eTag: unknown) => {
    if (typeof bucket !== "string" || !BUCKET.test(bucket)) return skipped.push("bad-bucket");
    if (typeof objectName !== "string" || !SNAPSHOT_NAME.test(objectName)) {
      return skipped.push("not-a-snapshot");
    }
    requests.push({
      bucket,
      objectName,
      eTag: typeof eTag === "string" && eTag ? normalizeETag(eTag) : null,
    });
  };

  if (!event || typeof event !== "object") return { requests, skipped: ["malformed-event"] };
  const e = event as Record<string, unknown>;
  if (Array.isArray(e.Records)) {
    for (const record of e.Records as unknown[]) {
      // Only the fields we read; every value is still checked before use.
      const r = record as {
        eventSource?: unknown;
        eventName?: unknown;
        s3?: { bucket?: { name?: unknown }; object?: { key?: unknown; eTag?: unknown } };
      } | null;
      if (
        r?.eventSource !== "aws:s3" ||
        typeof r.eventName !== "string" ||
        !r.eventName.startsWith("ObjectCreated:")
      ) {
        skipped.push("not-object-created");
        continue;
      }
      let key: unknown = r.s3?.object?.key;
      try {
        // S3 notifications URL-encode keys ("+" for spaces).
        key = typeof key === "string" ? decodeURIComponent(key.replace(/\+/g, " ")) : key;
      } catch {
        key = undefined;
      }
      add(r.s3?.bucket?.name, key, r.s3?.object?.eTag);
    }
    return { requests, skipped };
  }
  if (typeof e.objectName === "string" || typeof e.bucket === "string") {
    if (
      e.materialId !== undefined &&
      (typeof e.materialId !== "string" || !UUID.test(e.materialId))
    ) {
      return { requests, skipped: ["bad-material-id"] };
    }
    add(e.bucket, e.objectName, e.eTag);
    return { requests, skipped };
  }
  return { requests, skipped: ["malformed-event"] };
}

/** Checks one snapshot and tags it. Throws only for temporary problems (so Lambda retries). */
export async function processSnapshot(
  request: ProcessingRequest,
  s3: ProcessorS3,
  log: Logger,
): Promise<ProcessingOutcome> {
  const { bucket, objectName } = request;
  const head = await s3.headObject({ bucket, objectName });
  if (!head) {
    // Deleted (decided and cleaned up) or never existed: nothing to tag, not an error.
    return { kind: "skipped", objectName, reason: "missing-object" };
  }
  const eTag = normalizeETag(head.eTag);
  if (request.eTag && request.eTag !== eTag) {
    return { kind: "skipped", objectName, reason: "etag-changed" };
  }

  // Duplicate event / retry after the tags were written: leave the existing result alone.
  const existing = await s3.getObjectTags({ bucket, objectName });
  if (existing[TAG.status] && existing[TAG.etag] === eTag) {
    return { kind: "duplicate", objectName };
  }

  const materialId = head.metadata[META.material] ?? "";
  const expectedType = head.metadata[META.expectedType] ?? "";
  const expectedSize = Number(head.metadata[META.expectedSize]);

  const reject = async (reason: string): Promise<ProcessingOutcome> => {
    await s3.putObjectTags({
      bucket,
      objectName,
      tags: {
        [TAG.status]: "rejected",
        [TAG.reason]: reason,
        [TAG.etag]: eTag,
        ...(UUID.test(materialId) ? { [TAG.material]: materialId } : {}),
      },
    });
    log.info({ objectName, materialId, reason }, "Snapshot rejected");
    return { kind: "rejected", objectName, reason };
  };

  if (!UUID.test(materialId) || !Number.isSafeInteger(expectedSize) || !expectedType) {
    return reject("missing-metadata");
  }
  const kind = kindForMimeType(expectedType);
  if (!kind) return reject("unsupported-type");
  // Size first, from the object's own metadata (never read more than the limit).
  if (head.sizeBytes > MAX_FILE_BYTES || head.sizeBytes > FILE_TYPES[kind].maxBytes) {
    return reject("too-large"); // per type: documents 25 MB, images 10 MB, MP4 videos 200 MB
  }
  if (head.sizeBytes !== expectedSize) return reject("size-mismatch");

  const bytes = await s3.getObject({ bucket, objectName });
  if (!bytes) return { kind: "skipped", objectName, reason: "missing-object" };
  if (bytes.length !== expectedSize) return reject("size-mismatch");
  const verdict = validateFileContent(bytes, kind);
  if (!verdict.ok) return reject(verdict.problem);

  // Clean: only now, with the hash of exactly these bytes.
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await s3.putObjectTags({
    bucket,
    objectName,
    tags: {
      [TAG.status]: "clean",
      [TAG.sha256]: sha256,
      [TAG.etag]: eTag,
      [TAG.material]: materialId,
    },
  });
  log.info({ objectName, materialId }, "Snapshot clean");
  return { kind: "clean", objectName, sha256 };
}

/**
 * The Lambda handler logic. Processes every record; a temporary failure in any record is thrown
 * after the others were attempted, so the invocation is retried (already-tagged snapshots are
 * then recognised as duplicates).
 */
export async function handleEvent(
  event: unknown,
  s3: ProcessorS3,
  log: Logger,
): Promise<ProcessingOutcome[]> {
  const { requests, skipped } = parseEvent(event);
  const outcomes: ProcessingOutcome[] = skipped.map((reason) => ({
    kind: "skipped",
    objectName: null,
    reason,
  }));
  for (const reason of skipped) log.warn({ reason }, "Event record skipped");
  let failure: unknown = null;
  for (const request of requests) {
    try {
      outcomes.push(await processSnapshot(request, s3, log));
    } catch (error) {
      failure ??= error;
      log.warn(
        { objectName: request.objectName, err: error instanceof Error ? error.name : "unknown" },
        "Temporary failure; the invocation will be retried",
      );
    }
  }
  if (failure) throw failure;
  return outcomes;
}
