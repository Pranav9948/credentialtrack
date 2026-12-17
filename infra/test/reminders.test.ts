/** Reminder stack tests (Stage 15). Pure synthesis: no AWS calls. All ids below are invented. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { ReminderStack, reminderSettings } from "../lib/reminder-stack";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const CONTEXT: Record<string, string> = {
  vpcId: "vpc-0123456789abcdef0",
  subnetIds: "subnet-0123456789abcdef1,subnet-0123456789abcdef2",
  databaseHost: "db.example.ap-southeast-2.rds.amazonaws.com",
  databaseSgId: "sg-0123456789abcdef1",
  secretsEndpointSgId: "sg-0123456789abcdef3",
  appDbPasswordArn:
    "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:credentialtrack/dev/test-AbCdEf",
};
const settings = (over: Record<string, unknown> = {}) =>
  reminderSettings((name) => ({ ...CONTEXT, ...over })[name]);

const cdkJson = JSON.parse(readFileSync(path.join(__dirname, "..", "cdk.json"), "utf8"));
const stack = new ReminderStack(
  new App({ context: { ...cdkJson.context, stage: "dev" } }),
  "CredentialTrack-Reminders-dev",
  { env: { region: "ap-southeast-2" }, stage: "dev", settings: settings(), lambdaCode: "stub" },
);
const template = Template.fromStack(stack).toJSON() as Json;
const ofType = (type: string): [string, Json][] =>
  (Object.entries(template.Resources) as [string, Json][])
    .filter(([, r]) => r.Type === type)
    .map(([id, r]) => [id, r.Properties]);

describe("reminder stack", () => {
  it("names every missing or badly formed setting and prints none of them", () => {
    assert.throws(
      () => reminderSettings(() => undefined),
      (e: Error) => Object.keys(CONTEXT).every((name) => e.message.includes(name)),
    );
    for (const [name, value] of [
      ["subnetIds", "subnet-0123456789abcdef1"],
      ["databaseHost", "evil.example/x?.rds.amazonaws.com"],
      [
        "appDbPasswordArn",
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:other-AbCdEf",
      ],
      ["vpcId", 7],
    ]) {
      assert.throws(
        () => settings({ [name as string]: value }),
        (e: Error) =>
          e.message.startsWith(`Missing or badly formed: ${name}.`) &&
          !e.message.includes(String(value)),
      );
    }
  });
  it("starts one Lambda every 6 hours, without automatic repeats", () => {
    const rules = ofType("AWS::Events::Rule");
    assert.equal(rules.length, 1);
    assert.equal(rules[0][1].ScheduleExpression, "rate(6 hours)");
    assert.deepEqual(rules[0][1].Targets[0].RetryPolicy, {
      MaximumEventAgeInSeconds: 300,
      MaximumRetryAttempts: 0,
    });
    assert.equal(ofType("AWS::Lambda::Function").length, 1);
    const [[, permission]] = ofType("AWS::Lambda::Permission");
    assert.equal(permission.Principal, "events.amazonaws.com");
    assert.ok(permission.SourceArn);
  });
  it("runs in the private subnets and reaches only the database and the secrets endpoint", () => {
    const [[, fn]] = ofType("AWS::Lambda::Function");
    assert.deepEqual(fn.VpcConfig.SubnetIds, CONTEXT.subnetIds.split(","));
    const [[sgId, group]] = ofType("AWS::EC2::SecurityGroup");
    const from = { "Fn::GetAtt": [sgId, "GroupId"] };
    assert.deepEqual(
      ofType("AWS::EC2::SecurityGroupIngress").map(([, r]) => [
        r.GroupId,
        r.FromPort,
        r.ToPort,
        r.SourceSecurityGroupId,
      ]),
      [
        [CONTEXT.databaseSgId, 5432, 5432, from],
        [CONTEXT.secretsEndpointSgId, 443, 443, from],
      ],
    );
    assert.deepEqual(
      ofType("AWS::EC2::SecurityGroupEgress")
        .map(([, r]) => r)
        .concat(group.SecurityGroupEgress ?? [])
        .map((r: Json) => [r.DestinationSecurityGroupId, r.FromPort, r.ToPort]),
      [
        [CONTEXT.databaseSgId, 5432, 5432],
        [CONTEXT.secretsEndpointSgId, 443, 443],
      ],
    );
  });
  it("uses the application role over TLS and may read exactly its password", () => {
    const [[, fn]] = ofType("AWS::Lambda::Function");
    const env = fn.Environment.Variables;
    assert.match(env.DATABASE_URL, /^postgres:\/\/credentialtrack_app@db\.example\./);
    assert.match(env.DATABASE_URL, /sslmode=verify-full/);
    assert.equal(env.DB_SECRET_ARN, CONTEXT.appDbPasswordArn);
    const policies = ofType("AWS::IAM::Policy");
    assert.equal(policies.length, 1);
    assert.deepEqual(policies[0][1].PolicyDocument.Statement, [
      {
        Sid: "DatabasePassword",
        Effect: "Allow",
        Action: "secretsmanager:GetSecretValue",
        Resource: CONTEXT.appDbPasswordArn,
      },
    ]);
  });
  it("creates nothing that costs money while idle: no endpoint, secret, key or database", () => {
    const types = new Set(Object.values(template.Resources as Json).map((r: Json) => r.Type));
    assert.deepEqual([...types].sort(), [
      "AWS::EC2::SecurityGroup",
      "AWS::EC2::SecurityGroupEgress",
      "AWS::EC2::SecurityGroupIngress",
      "AWS::Events::Rule",
      "AWS::IAM::Policy",
      "AWS::IAM::Role",
      "AWS::Lambda::EventInvokeConfig",
      "AWS::Lambda::Function",
      "AWS::Lambda::Permission",
      "AWS::Logs::LogGroup",
    ]);
  });
});
