#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { ReminderStack, reminderSettings } from "../lib/reminder-stack";

/**
 * CDK entry point of the reminder stack (Stage 15). Separate from bin/infra.ts and
 * bin/integrations.ts, so that no other stack is part of this deployment:
 *
 *   npx cdk diff --app "npx tsx bin/reminders.ts" -c stage=dev -c vpcId=vpc-... (and the rest)
 *
 * The settings are listed in lib/reminder-stack.ts. `-c lambdaCode=stub`: placeholder code (tests).
 */
const app = new App();
const stage: string = app.node.tryGetContext("stage") ?? "dev";

new ReminderStack(app, `CredentialTrack-Reminders-${stage}`, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: "ap-southeast-2" },
  description: `CredentialTrack in-app reminders - ${stage}`,
  stage,
  settings: reminderSettings((name) => app.node.tryGetContext(name)),
  lambdaCode: app.node.tryGetContext("lambdaCode") === "stub" ? "stub" : "bundle",
});

Tags.of(app).add("Project", "CredentialTrack");
Tags.of(app).add("Stage", stage);
Tags.of(app).add("ManagedBy", "CDK");
