#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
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

new AuthStack(app, `CredentialTrack-Auth-${stage}`, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: "ap-southeast-2" },
  description: `CredentialTrack authentication (Cognito) - ${stage}`,
  stage,
  appUrl,
});

Tags.of(app).add("Project", "CredentialTrack");
Tags.of(app).add("Stage", stage);
Tags.of(app).add("ManagedBy", "CDK");
