import { Duration, RemovalPolicy } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3n from "aws-cdk-lib/aws-s3-notifications";
import { Construct } from "constructs";
import type { FileStorage } from "./file-storage";
import { appFunction, type LambdaCodeMode } from "./lambda-code";

export interface FileProcessorProps {
  stage: string;
  isProd: boolean;
  storage: FileStorage;
  lambdaCode: LambdaCodeMode;
}

/**
 * Materials verification (Stage 9.7 logic, deployed shape from Stage 12.10): the bucket's
 * ObjectCreated notification for `verifying/` invokes the processor, which checks the snapshot
 * and writes result TAGS on it. Not in the VPC, no database, no secrets. Its role may only read
 * `verifying/*` (and its tags) and write those tags.
 */
export class FileProcessor extends Construct {
  readonly fn: lambda.Function;

  constructor(scope: Construct, id: string, props: FileProcessorProps) {
    super(scope, id);
    const { stage, storage } = props;
    const logGroup = new logs.LogGroup(this, "Logs", {
      logGroupName: `/credentialtrack/${stage}/file-processor`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: props.isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    this.fn = appFunction(this, "Function", props.lambdaCode, {
      entry: "file-processor-entry.ts",
      handler: "handler",
      description: `CredentialTrack ${stage}: checks uploaded files (verifying/ snapshots)`,
      // Reads the whole snapshot (largest allowed upload: a 200 MB MP4 video) and hashes it.
      memorySize: 2048,
      timeout: Duration.minutes(2),
      environment: { NODE_OPTIONS: "--enable-source-maps" },
      logGroup,
      // Temporary S3 errors are thrown: Lambda retries; results are idempotent (per ETag).
      retryAttempts: 2,
    });
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "VerificationSnapshotsOnly",
        actions: ["s3:GetObject", "s3:GetObjectTagging", "s3:PutObjectTagging"],
        resources: [storage.objects("verifying/")],
      }),
    );
    storage.bucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(this.fn),
      { prefix: "verifying/" },
    );
  }
}
