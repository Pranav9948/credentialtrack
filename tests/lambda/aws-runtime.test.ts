import { describe, expect, it } from "vitest";
import { loadDatabasePassword, s3StorageFromEnv } from "@/lambda/aws-runtime";
import type { S3Operations } from "@/server/storage/s3";

/**
 * Stage 12.10: start-up of the export Lambdas in AWS - with fakes only (no AWS calls).
 */
const ARN =
  "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:credentialtrack/dev/db-app-AbC123";

describe("database password from Secrets Manager", () => {
  it("reads the secret once into PGPASSWORD; never when there is no ARN or a password already", async () => {
    const reads: string[] = [];
    const reader = {
      read: async (arn: string) => {
        reads.push(arn);
        return "s3cret-value";
      },
    };
    const env: Record<string, string | undefined> = { DB_SECRET_ARN: ARN };
    await loadDatabasePassword(env, reader);
    expect(env.PGPASSWORD).toBe("s3cret-value");
    await loadDatabasePassword(env, reader); // already set: no second read
    expect(reads).toEqual([ARN]);

    const local: Record<string, string | undefined> = {};
    await loadDatabasePassword(local, reader);
    expect(local.PGPASSWORD).toBeUndefined();
    expect(reads).toHaveLength(1);
  });

  it("an invalid ARN or a failing read is an error that never contains a value", async () => {
    const reader = {
      read: async () => {
        throw new Error("AccessDeniedException");
      },
    };
    await expect(loadDatabasePassword({ DB_SECRET_ARN: "not-an-arn" }, reader)).rejects.toThrow(
      "DB_SECRET_ARN is not a Secrets Manager ARN",
    );
    const env: Record<string, string | undefined> = { DB_SECRET_ARN: ARN };
    await expect(loadDatabasePassword(env, reader)).rejects.toThrow("AccessDeniedException");
    expect(env.PGPASSWORD).toBeUndefined();
  });
});

describe("S3 storage of the export Lambdas", () => {
  const ops = {} as S3Operations;

  it("needs the bucket and region; names the variable, never the value", () => {
    expect(() => s3StorageFromEnv({ AWS_REGION: "ap-southeast-2" }, ops)).toThrow(
      "FILE_STORAGE_S3_BUCKET is not set or invalid",
    );
    expect(() =>
      s3StorageFromEnv(
        { FILE_STORAGE_S3_BUCKET: "Bad_Bucket!", AWS_REGION: "ap-southeast-2" },
        ops,
      ),
    ).toThrow(/^FILE_STORAGE_S3_BUCKET is not set or invalid$/);
    expect(() => s3StorageFromEnv({ FILE_STORAGE_S3_BUCKET: "ct-files" }, ops)).toThrow(
      "AWS_REGION is not set",
    );
  });

  it("is S3 storage that can NEVER issue a download link (no signing key in the Lambda)", async () => {
    const storage = s3StorageFromEnv(
      { FILE_STORAGE_S3_BUCKET: "ct-files", AWS_REGION: "ap-southeast-2" },
      ops,
    );
    expect(storage.driver).toBe("s3");
    await expect(
      storage.createDownloadLink({
        area: "exports",
        key: "6f1c1b2a-1111-4111-8111-111111111111/6f1c1b2a-2222-4222-8222-222222222222",
        fileName: "a.csv",
        contentType: "text/csv",
        disposition: "attachment",
      }),
    ).rejects.toThrow("Download links cannot be issued by this process");
  });
});
