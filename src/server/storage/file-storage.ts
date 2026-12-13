import "server-only";
import { FILE_TYPES, kindForMimeType } from "@/lib/file-rules";
import type { DownloadArea, StorageArea } from "./keys";

/**
 * The storage abstraction (Stage 9.3). Business logic (materials service, Stage 9.4) talks only to
 * this interface - never to S3, CloudFront or the file system directly.
 *
 *   local  development and tests: files on the local disk, links signed with HMAC
 *   s3     production: private S3 bucket, uploads with short-lived S3 POST forms, downloads
 *          through CloudFront signed URLs
 *
 * Keys are internal storage keys (see ./keys.ts); every method validates them. Nothing returned
 * here contains a storage key, a disk path, a bucket credential or a signing secret - except
 * that a link is, of course, a short-lived capability to that one file.
 */

/** Uploads are authorized for 10 minutes; download links for 5 minutes. */
export const UPLOAD_AUTHORIZATION_SECONDS = 10 * 60;
export const DOWNLOAD_LINK_SECONDS = 5 * 60;
/**
 * Watch links (MP4 videos played in the page) last 2 hours: the browser keeps fetching pieces of
 * the video with the same link while it plays, so a 5-minute link would stop longer videos.
 */
export const WATCH_LINK_SECONDS = 2 * 60 * 60;

/** How long a link lasts: "download" (default, 5 minutes) or "watch" (2 hours, videos only). */
export type LinkLifetime = "download" | "watch";
export const linkLifetimeSeconds = (lifetime: LinkLifetime = "download"): number =>
  lifetime === "watch" ? WATCH_LINK_SECONDS : DOWNLOAD_LINK_SECONDS;

export interface StoredObject {
  sizeBytes: number;
  contentType: string | null;
  /** Processing results (e.g. ct-status, ct-sha256 written by the file-processing Lambda). */
  tags: Readonly<Record<string, string>>;
}

/** What a browser needs to upload ONE file directly to storage (multipart form POST). */
export interface UploadAuthorization {
  method: "POST";
  /** Same-origin path (local) or the bucket URL (S3). */
  url: string;
  /** Form fields to send BEFORE the file field ("file"). Opaque to the app. */
  fields: Readonly<Record<string, string>>;
  expiresAt: Date;
}

export interface DownloadLink {
  url: string;
  expiresAt: Date;
}

export type Disposition = "attachment" | "inline";

/**
 * Optional per-call options (Stage 12.9). `signal` bounds a storage call in time: when it aborts
 * (e.g. AbortSignal.timeout(5000)) the call rejects with the signal's reason - the S3 driver also
 * hands it to the SDK so the request itself is cancelled. Callers that pass nothing behave as
 * before.
 */
export interface StorageCallOptions {
  signal?: AbortSignal;
}

export interface HeadOptions extends StorageCallOptions {
  /** Read the object's tags too (default true). A plain existence/size check passes false. */
  tags?: boolean;
}

/** A link would expire (almost) immediately: its cap (notAfter) is less than 1 second away. */
export class LinkExpiredError extends Error {
  constructor() {
    super("The download link would already be expired");
    this.name = "LinkExpiredError";
  }
}

/**
 * When a download link issued at `nowMs` expires: DOWNLOAD_LINK_SECONDS later, or earlier at
 * `notAfter` (Stage 12.9: an export's link never outlives the export). Whole seconds (the local
 * token and CloudFront policies use epoch seconds), never rounded up past the cap.
 */
export function downloadLinkExpiry(nowMs: number, notAfter?: Date): Date {
  let seconds = Math.floor(nowMs / 1000) + DOWNLOAD_LINK_SECONDS;
  if (notAfter !== undefined) {
    const cap = notAfter.getTime();
    if (!Number.isFinite(cap)) throw new LinkExpiredError();
    seconds = Math.min(seconds, Math.floor(cap / 1000));
  }
  if (seconds * 1000 - nowMs < 1000) throw new LinkExpiredError();
  return new Date(seconds * 1000);
}

/** Runs `work`, rejecting with the signal's reason as soon as it aborts (or if it already has). */
export async function abortable<T>(signal: AbortSignal | undefined, work: () => Promise<T>) {
  if (!signal) return work();
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export interface FileStorage {
  readonly driver: "local" | "s3";

  /** Authorize the browser to upload exactly `sizeBytes` bytes of `contentType` into "incoming". */
  createUploadAuthorization(input: {
    key: string;
    contentType: string;
    sizeBytes: number;
  }): Promise<UploadAuthorization>;

  /** Server-side save (e.g. the local upload endpoint, tests). Overwrites. */
  put(
    area: StorageArea,
    key: string,
    body: Uint8Array,
    options: { contentType: string; tags?: Record<string, string> },
  ): Promise<void>;

  /** Size, type and tags (empty with `tags: false`) - or null if there is no such object. */
  head(area: StorageArea, key: string, options?: HeadOptions): Promise<StoredObject | null>;

  /** Bytes [start, end) of an object (e.g. the file signature). Empty if out of range. */
  readRange(area: StorageArea, key: string, start: number, end: number): Promise<Uint8Array>;

  /** Remove an object. Idempotent (no error if it does not exist). */
  delete(area: StorageArea, key: string, options?: StorageCallOptions): Promise<void>;

  /**
   * After this, no NEW upload for this key is accepted (called as soon as the material's upload
   * is decided: processing, available, rejected or abandoned). Idempotent.
   *   local  enforced: the upload endpoint refuses (checked before AND after writing)
   *   s3     an issued S3 POST form cannot be revoked; a late object can only land in "incoming"
   *          (which is never served - finalize validates the copy in "files") and is removed by
   *          the bucket's incoming lifecycle rule (Stage 9.8)
   */
  closeUploads(key: string): Promise<void>;

  /** Has closeUploads been called for this key? (always false for s3 - see above) */
  uploadsClosed(key: string): Promise<boolean>;

  /**
   * True when an asynchronous processor (the file-processing Lambda, Stage 9.7) also checks each
   * snapshot: finalize then waits for its result (processingResult) before deciding.
   */
  readonly externalProcessing: boolean;

  /**
   * Snapshot of the current upload for verification, for ONE processing claim: copies "incoming"
   * to an object named after the claim (attempt.id = the claim token, unique per claim) that no
   * upload form can write, carrying the database's expectations as metadata for the processor.
   * Verification reads ONLY this snapshot, and publishStaged copies exactly it to "files".
   * null if nothing was uploaded.
   */
  stageUpload(key: string, attempt: StagingAttempt): Promise<StagedUpload | null>;

  /** The snapshot of a claim, if it exists (a later finalize call for the same claim). */
  findStaged(key: string, attemptId: string): Promise<StagedUpload | null>;

  /**
   * The asynchronous processor's verdict on a snapshot, or null while it has none yet (always
   * null without externalProcessing). The app still checks the bytes itself.
   */
  processingResult(staged: StagedUpload): Promise<ProcessingResult | null>;

  /** Bytes [start, end) of a staged snapshot. */
  readStaged(staged: StagedUpload, start: number, end: number): Promise<Uint8Array>;

  /**
   * Publishes a verified snapshot as the material's file ("files"), replacing anything there.
   * Called only by the holder of the CURRENT processing claim, inside its decision transaction.
   */
  publishStaged(staged: StagedUpload): Promise<void>;

  /** Removes a snapshot. Idempotent. */
  deleteStaged(staged: StagedUpload): Promise<void>;

  /**
   * A short-lived (5 minute) link to a file in "files" (or "exports"). The caller has checked access.
   * `lifetime: "watch"` makes it last 2 hours instead (video playback; the caller allows it only
   * for videos).
   * `notAfter` (optional, Stage 12.9) caps the expiry - see downloadLinkExpiry; throws
   * LinkExpiredError when the cap is less than a second away. Signing is local (no I/O).
   */
  createDownloadLink(input: {
    key: string;
    fileName: string;
    contentType: string;
    disposition: Disposition;
    notAfter?: Date;
    lifetime?: LinkLifetime;
    /** Stage 12.10: "exports" for report exports; default "files". */
    area?: DownloadArea;
  }): Promise<DownloadLink>;
}

/**
 * The Content-Disposition header value for a cleaned display name: an ASCII fallback plus the
 * exact UTF-8 name (RFC 6266 / RFC 5987).
 */
export function contentDisposition(fileName: string, disposition: Disposition): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Same rules for every driver: an accepted type, within its size limit. */
export function checkTypeAndSize(contentType: string, sizeBytes: number): void {
  const kind = kindForMimeType(contentType);
  if (!kind || contentType !== FILE_TYPES[kind].mimeType) {
    throw new Error("Unsupported file type");
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > FILE_TYPES[kind].maxBytes) {
    throw new Error("File size not allowed");
  }
}

/** Headers for every file response we serve ourselves (local driver): never sniffed, never
 *  cached, sandboxed, no referrer. (CloudFront gets the same policy in Stage 9.8.) */
export const FILE_RESPONSE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;

/**
 * A verification snapshot (stageUpload). Server-internal: never sent to a browser. `id` is the
 * processing claim token (digits, unique per claim), so every claim gets its own immutable object.
 */
export interface StagedUpload {
  key: string;
  id: string;
  sizeBytes: number;
  contentType: string | null;
  /** The snapshot object's version identity (S3 ETag), if the driver has one. */
  eTag: string | null;
}

/** What the database expects of the file (written onto the snapshot for the processor). */
export interface StagingAttempt {
  /** The claim token. */
  id: string;
  materialId: string;
  expectedSize: number;
  expectedType: string;
}

export type ProcessingResult =
  | { status: "clean"; sha256: string; eTag: string; materialId: string }
  | { status: "rejected"; reason: string; eTag: string; materialId: string | null };

/** A staging attempt id: the claim token (an integer number of microseconds). */
export const ATTEMPT_ID_PATTERN = /^[0-9]{1,20}$/;
