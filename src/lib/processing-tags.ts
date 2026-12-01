/**
 * Names shared by the app (src/server/storage/s3.ts) and the file-processing Lambda
 * (src/lambda/file-processor.ts), Stage 9.7. Pure constants - safe anywhere.
 */

/** Object METADATA the app writes on a verification snapshot (from the database row). */
export const SNAPSHOT_METADATA = {
  material: "ct-material-id",
  expectedSize: "ct-expected-size",
  expectedType: "ct-expected-type",
} as const;

/** Object TAGS the Lambda writes on a snapshot after checking it (copied to the final object). */
export const PROCESSING_TAGS = {
  status: "ct-status",
  sha256: "ct-sha256",
  reason: "ct-reason",
  etag: "ct-etag",
  material: "ct-material",
} as const;

/** Rejection codes the Lambda may report (anything else is treated as "processing-failed"). */
export const PROCESSING_REASONS = [
  "empty",
  "too-large",
  "unsupported-type",
  "extension-mismatch",
  "signature-mismatch",
  "malformed",
  "macros-not-allowed",
  "encrypted",
  "size-mismatch",
  "missing-metadata",
] as const;
