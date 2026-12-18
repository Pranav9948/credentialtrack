import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { defaultAwsS3Operations } from "@/server/storage/aws-s3-operations";
import { configureFileStorage } from "@/server/storage/config";
import type { S3Operations } from "@/server/storage/s3";
import { S3FileStorage } from "@/server/storage/s3";

/**
 * Start-up of the export Lambdas in AWS (Stage 12.10; docs/stage-12.10-design.md §7).
 *
 *   DB_SECRET_ARN            the Secrets Manager secret holding the application role's password
 *                            (a plain string). Read ONCE per container through the VPC interface
 *                            endpoint and handed to node-postgres as PGPASSWORD - never logged,
 *                            never in the function configuration.
 *   FILE_STORAGE_S3_BUCKET   the private files bucket
 *   AWS_REGION               set by Lambda
 *
 * The storage built here has NO CloudFront signer: these functions never issue download links.
 * Every problem is a clear error naming the variable, never a value.
 */
type Env = Record<string, string | undefined>;

export interface SecretReader {
  read(secretArn: string): Promise<string>;
}

/** A configuration problem; `code` is the variable's NAME (safe to log), never its value. */
export class AwsConfigError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AwsConfigError";
  }
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const SECRET_ARN = /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/;

/** `client`: only for tests (a simulated Secrets Manager). */
export function secretsManagerReader(
  region: string,
  client: Pick<SecretsManagerClient, "send"> = new SecretsManagerClient({ region }),
): SecretReader {
  return {
    async read(secretArn) {
      const r = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
      if (typeof r.SecretString !== "string" || r.SecretString.length === 0) {
        throw new Error("The database secret has no value");
      }
      return r.SecretString;
    },
  };
}

/**
 * Sets PGPASSWORD from DB_SECRET_ARN (once). Without DB_SECRET_ARN nothing happens (local runs
 * use their own DATABASE_URL / PGPASSWORD).
 */
export async function loadDatabasePassword(
  env: Env = process.env,
  reader: SecretReader = secretsManagerReader(env.AWS_REGION ?? ""),
): Promise<void> {
  const arn = env.DB_SECRET_ARN?.trim();
  if (!arn || env.PGPASSWORD) return;
  if (!SECRET_ARN.test(arn))
    throw new AwsConfigError("DB_SECRET_ARN", "DB_SECRET_ARN is not a Secrets Manager ARN");
  env.PGPASSWORD = await reader.read(arn);
}

/** The S3 file storage for these functions (no link signer). */
export function s3StorageFromEnv(env: Env = process.env, operations?: S3Operations): S3FileStorage {
  const bucket = env.FILE_STORAGE_S3_BUCKET?.trim() ?? "";
  const region = env.AWS_REGION?.trim() ?? "";
  if (!BUCKET.test(bucket))
    throw new AwsConfigError(
      "FILE_STORAGE_S3_BUCKET",
      "FILE_STORAGE_S3_BUCKET is not set or invalid",
    );
  if (!region) throw new AwsConfigError("AWS_REGION", "AWS_REGION is not set");
  return new S3FileStorage({
    bucket,
    operations: operations ?? defaultAwsS3Operations(region),
  });
}

let prepared: Promise<S3FileStorage> | undefined;

/**
 * Once per container: the database password, then the storage, registered for the code that
 * reads it through getFileStorage() (evidence packs). A failure is not cached: the next
 * invocation tries again.
 */
export function prepareAwsRuntime(env: Env = process.env): Promise<S3FileStorage> {
  prepared ??= (async () => {
    const storage = s3StorageFromEnv(env);
    await loadDatabasePassword(env);
    configureFileStorage(storage);
    return storage;
  })().catch((error: unknown) => {
    prepared = undefined;
    throw error;
  });
  return prepared;
}
