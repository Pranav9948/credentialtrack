#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { App, Tags } from "aws-cdk-lib";
import { AppStack } from "../lib/app-stack";
import { AuthStack } from "../lib/auth-stack";
import { parseFilesPublicKeyPem } from "../lib/files-public-key";
import type { LambdaCodeMode } from "../lib/lambda-code";

/**
 * CDK entry point.
 *
 * - Account: taken from the AWS CLI profile you run with (--profile credentialtrack).
 * - Region:  fixed to ap-southeast-2 (the only region this AWS account allows).
 * - Stage:   "dev" by default; override with `-c stage=prod`.
 * - Files:   the CloudFront signing PUBLIC key (PEM) for file links (Stage 12.10). Required.
 *            Default: infra/keys/files-public-<stage>.pem (git-ignored: *.pem); override with
 *            `-c filesPublicKeyFile=<path>` (relative to infra/). The PRIVATE key never goes
 *            near this code.
 * - Lambdas: `-c lambdaCode=stub` uses placeholder code (infrastructure tests); default: bundle.
 */
const app = new App();

const stage: string = app.node.tryGetContext("stage") ?? "dev";
const appUrl: string = app.node.tryGetContext("appUrl") ?? "http://localhost:3000";

const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: "ap-southeast-2" };

const publicKeyFile: string = path.resolve(
  __dirname,
  "..",
  app.node.tryGetContext("filesPublicKeyFile") ?? `keys/files-public-${stage}.pem`,
);
if (!existsSync(publicKeyFile)) {
  throw new Error(
    `CloudFront signing PUBLIC key not found: ${publicKeyFile}. Create it (docs/DEPLOYMENT.md, ` +
      "Part 3A) or pass -c filesPublicKeyFile=<path>.",
  );
}
const filesPublicKeyPem = parseFilesPublicKeyPem(readFileSync(publicKeyFile, "utf8"));
const lambdaCode: LambdaCodeMode =
  app.node.tryGetContext("lambdaCode") === "stub" ? "stub" : "bundle";

const auth = new AuthStack(app, `CredentialTrack-Auth-${stage}`, {
  env,
  description: `CredentialTrack authentication (Cognito) - ${stage}`,
  stage,
  appUrl,
});

// Stage 7.7 hosting (docs/DEPLOYMENT.md). Costs money while it exists.
//   -c imageTag=v1      run app-v1 / migrate-v1 from ECR (without it: 0 containers)
//   -c desiredCount=1   number of web containers (default 1)
new AppStack(app, `CredentialTrack-App-${stage}`, {
  env,
  description: `CredentialTrack application hosting (ECS Fargate, RDS, CloudFront) - ${stage}`,
  stage,
  auth,
  imageTag: app.node.tryGetContext("imageTag"),
  desiredCount: Number(app.node.tryGetContext("desiredCount") ?? 1),
  filesPublicKeyPem,
  lambdaCode,
});

Tags.of(app).add("Project", "CredentialTrack");
Tags.of(app).add("Stage", stage);
Tags.of(app).add("ManagedBy", "CDK");
