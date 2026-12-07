import { S3Client } from "@aws-sdk/client-s3";
import { jsonLogger } from "../lib/report-exports/worker";
import { createAwsProcessorS3 } from "./aws-processor-s3";
import { handleEvent } from "./file-processor";

/**
 * The deployed file-processing Lambda (Stage 12.10): triggered by the bucket's ObjectCreated
 * notification for `verifying/` (Stage 9.7 logic in ./file-processor.ts). Not in the VPC and no
 * database access: it only reads a snapshot and writes its result tags. One S3 client per
 * container.
 */
let client: S3Client | undefined;
const log = jsonLogger();

export async function handler(event: unknown) {
  client ??= new S3Client({ region: process.env.AWS_REGION });
  return handleEvent(event, createAwsProcessorS3(client), log);
}
