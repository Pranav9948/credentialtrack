import "server-only";
import { logger } from "@/server/log/logger";
import { createCloudFrontSigner } from "./cloudfront";
import type { FileStorage } from "./file-storage";
import { defaultAwsS3Operations } from "./aws-s3-operations";
import { DEFAULT_LOCAL_DIR, LocalFileStorage } from "./local";
import { S3FileStorage, type S3Operations } from "./s3";

/**
 * Which file storage to use (Stage 9.3). Server-only environment variables (never NEXT_PUBLIC_):
 *
 *   FILE_STORAGE_DRIVER                 "local" | "s3"; unset = file storage OFF
 *   FILE_STORAGE_SIGNING_SECRET         local: HMAC/encryption secret for links (>= 32 chars)
 *   FILE_STORAGE_LOCAL_DIR              local: folder (default .data/file-storage, git-ignored)
 *   FILE_STORAGE_S3_BUCKET              s3: private bucket name
 *   FILE_STORAGE_S3_REGION              s3: e.g. ap-southeast-2
 *   FILE_STORAGE_CLOUDFRONT_URL         s3: https://<files distribution domain>
 *   FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID s3: public key id of the trusted key group
 *   FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY s3: RSA private key (PEM; "\n" escapes allowed)
 *
 * Rules: incomplete configuration -> "misconfigured" (storage stays OFF, the problems name the
 * variables, never their values); S3 never silently falls back to local; local is refused in
 * production. AWS credentials are NOT configured here (ECS task role at runtime).
 */
export type StorageResolution =
  | { status: "disabled" }
  | { status: "misconfigured"; problems: string[] }
  | { status: "unavailable"; reason: string }
  | { status: "ready"; storage: FileStorage };

type Env = Record<string, string | undefined>;

export function resolveFileStorage(
  env: Env = process.env,
  // s3Operations: undefined = the real AWS SDK adapter (Stage 12.10); null = none (tests).
  deps: { s3Operations?: S3Operations | null; cwd?: string; now?: () => number } = {},
): StorageResolution {
  const driver = env.FILE_STORAGE_DRIVER?.trim() ?? "";
  if (!driver) return { status: "disabled" };
  if (driver === "local") return resolveLocal(env, deps);
  if (driver === "s3") return resolveS3(env, deps);
  return { status: "misconfigured", problems: ["FILE_STORAGE_DRIVER must be local or s3"] };
}

function resolveLocal(env: Env, deps: { cwd?: string; now?: () => number }): StorageResolution {
  const problems: string[] = [];
  if (env.NODE_ENV === "production") {
    problems.push("FILE_STORAGE_DRIVER=local is not allowed in production");
  }
  const secret = env.FILE_STORAGE_SIGNING_SECRET ?? "";
  if (secret.length < 32)
    problems.push("FILE_STORAGE_SIGNING_SECRET must be at least 32 characters");
  const rootDir = env.FILE_STORAGE_LOCAL_DIR?.trim() || DEFAULT_LOCAL_DIR;
  try {
    LocalFileStorage.checkRootDir(rootDir, deps.cwd ?? process.cwd());
  } catch {
    problems.push("FILE_STORAGE_LOCAL_DIR must be a dedicated folder outside public/ and .next/");
  }
  if (problems.length > 0) return { status: "misconfigured", problems };
  return {
    status: "ready",
    storage: new LocalFileStorage({ rootDir, secret, cwd: deps.cwd, now: deps.now }),
  };
}

function resolveS3(
  env: Env,
  deps: { s3Operations?: S3Operations | null; now?: () => number },
): StorageResolution {
  const problems: string[] = [];
  const bucket = env.FILE_STORAGE_S3_BUCKET?.trim() ?? "";
  const region = env.FILE_STORAGE_S3_REGION?.trim() ?? "";
  const cloudFrontUrl = env.FILE_STORAGE_CLOUDFRONT_URL?.trim() ?? "";
  const keyPairId = env.FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID?.trim() ?? "";
  const privateKeyPem = (env.FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY ?? "").replace(/\\n/g, "\n");

  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    problems.push("FILE_STORAGE_S3_BUCKET must be a valid bucket name");
  }
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) {
    problems.push("FILE_STORAGE_S3_REGION must be an AWS region such as ap-southeast-2");
  }
  if (!/^https:\/\/[a-z0-9.-]+\/?$/i.test(cloudFrontUrl)) {
    problems.push("FILE_STORAGE_CLOUDFRONT_URL must be https://<domain> without a path");
  }
  let signer: ReturnType<typeof createCloudFrontSigner> | null = null;
  if (!keyPairId || !privateKeyPem) {
    problems.push(
      "FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID and FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY are required",
    );
  } else {
    try {
      signer = createCloudFrontSigner({ keyPairId, privateKeyPem });
    } catch {
      problems.push(
        "FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID / FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY are not a valid RSA key pair id / key",
      );
    }
  }
  if (problems.length > 0 || !signer) return { status: "misconfigured", problems };

  // The AWS SDK adapter (Stage 12.10). Never falls back to local storage.
  const operations =
    deps.s3Operations === undefined ? defaultAwsS3Operations(region) : deps.s3Operations;
  if (!operations) {
    return { status: "unavailable", reason: "No S3 adapter was provided" };
  }
  return {
    status: "ready",
    storage: new S3FileStorage({
      bucket,
      cloudFrontUrl,
      operations,
      signer,
      now: deps.now,
    }),
  };
}

let cached: StorageResolution | undefined;

/**
 * The configured file storage, or null when it is off, incomplete or unavailable (callers then
 * refuse uploads/downloads with a clear message). Problems are logged once - names, never values.
 */
export function getFileStorage(): FileStorage | null {
  if (cached === undefined) {
    cached = resolveFileStorage();
    if (cached.status === "misconfigured") {
      logger.error({ problems: cached.problems }, "File storage is misconfigured and turned off");
    } else if (cached.status === "unavailable") {
      logger.warn({ reason: cached.reason }, "File storage is unavailable");
    }
  }
  return cached.status === "ready" ? cached.storage : null;
}

/**
 * Processes without Next.js (the export Lambda, Stage 12.10) register the storage they built
 * themselves: S3 WITHOUT a link signer - they never issue download links.
 */
export function configureFileStorage(storage: FileStorage): void {
  cached = { status: "ready", storage };
}

/** Tests: choose the storage explicitly (null = off) or reset to the environment (undefined). */
export function setFileStorageForTests(storage: FileStorage | null | undefined): void {
  cached =
    storage === undefined
      ? undefined
      : storage === null
        ? { status: "disabled" }
        : { status: "ready", storage };
}
