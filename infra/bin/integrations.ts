#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { integrationSettings } from "../lib/integration-settings";
import { IntegrationStack } from "../lib/integration-stack";

/**
 * CDK entry point of the integrations stack (Stage 13.8). Separate from bin/infra.ts, so that the
 * App and Auth stacks are never part of this deployment:
 *
 *   npx cdk diff --app "npx tsx bin/integrations.ts" -c stage=dev -c vpcId=vpc-... (and the rest)
 *
 * The ids are listed in lib/integration-settings.ts. `-c lambdaCode=stub`: placeholder code (tests).
 */
const app = new App();
const stage: string = app.node.tryGetContext("stage") ?? "dev";

new IntegrationStack(app, `CredentialTrack-Integrations-${stage}`, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: "ap-southeast-2" },
  description: `CredentialTrack integrations (webhooks, external API, event processor) - ${stage}`,
  stage,
  settings: integrationSettings((name) => app.node.tryGetContext(name)),
  lambdaCode: app.node.tryGetContext("lambdaCode") === "stub" ? "stub" : "bundle",
});

Tags.of(app).add("Project", "CredentialTrack");
Tags.of(app).add("Stage", stage);
Tags.of(app).add("ManagedBy", "CDK");
