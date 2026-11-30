#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { AppStack } from "../lib/app-stack";
import { AuthStack } from "../lib/auth-stack";

/**
 * CDK entry point.
 *
 * - Account: taken from the AWS CLI profile you run with (--profile credentialtrack).
 * - Region:  fixed to ap-southeast-2 (the only region this AWS account allows).
 * - Stage:   "dev" by default; override with `-c stage=prod`.
 */
const app = new App();

const stage: string = app.node.tryGetContext("stage") ?? "dev";
const appUrl: string = app.node.tryGetContext("appUrl") ?? "http://localhost:3000";

const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: "ap-southeast-2" };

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
});

Tags.of(app).add("Project", "CredentialTrack");
Tags.of(app).add("Stage", stage);
Tags.of(app).add("ManagedBy", "CDK");
