/**
 * Integrations stack tests (Stage 13.8). Pure synthesis: no AWS calls, no credentials.
 * Run: `npm test` in infra/. All ids below are invented.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { integrationSettings } from "../lib/integration-settings";
import {
  ACCESS_TOKEN_MINUTES,
  API_ROUTE_KEYS,
  API_SCOPES,
  AUTOMATION_ROUTE_KEYS,
  AUTOMATION_SCOPES,
  AUTOMATION_THROTTLE,
  CONCURRENCY,
  DATABASE_PASSWORD_ROLES,
  databasePasswordSecretName,
  IntegrationStack,
  RETAINED_STAGES,
  WEBHOOK_ROUTE_KEY,
} from "../lib/integration-stack";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const CONTEXT: Record<string, string> = {
  vpcId: "vpc-0123456789abcdef0",
  subnetIds: "subnet-0123456789abcdef1,subnet-0123456789abcdef2",
  routeTableIds: "rtb-0123456789abcdef1,rtb-0123456789abcdef2",
  databaseHost: "db.example.ap-southeast-2.rds.amazonaws.com",
  databaseSgId: "sg-0123456789abcdef1",
  appSgId: "sg-0123456789abcdef2",
  secretsEndpointSgId: "sg-0123456789abcdef3",
  userPoolId: "ap-southeast-2_TestPool1",
  webTaskRoleName: "test-web-role",
};
const settings = (over: Record<string, unknown> = {}) =>
  integrationSettings((name) => ({ ...CONTEXT, ...over })[name]);

function synth(stage: string): Json {
  const cdkJson = JSON.parse(readFileSync(path.join(__dirname, "..", "cdk.json"), "utf8"));
  const app = new App({ context: { ...cdkJson.context, stage } });
  const stack = new IntegrationStack(app, `CredentialTrack-Integrations-${stage}`, {
    env: { region: "ap-southeast-2" },
    stage,
    settings: settings(),
    lambdaCode: "stub",
  });
  return Template.fromStack(stack).toJSON();
}
const dev = synth("dev");
const ofType = (type: string, t = dev) =>
  Object.entries(t.Resources as Json).filter(([, r]) => r.Type === type) as [string, Json][];
/** The one resource of this type whose logical id starts with `prefix`. */
const one = (type: string, prefix = "", t = dev): [string, Json] => {
  const found = ofType(type, t).filter(([id]) => id.startsWith(prefix));
  assert.equal(found.length, 1, `exactly one ${type} ${prefix}*`);
  return [found[0][0], found[0][1].Properties];
};
const list = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);
const repoFile = (...p: string[]) => readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");

const FUNCTIONS = ["Webhook", "Api", "Processor", "Cleanup", "Automation", "Authorizer"];
const fn = (prefix: string) => one("AWS::Lambda::Function", prefix)[1];
const statements = (prefix: string): Json[] =>
  one("AWS::IAM::Policy", `${prefix}ServiceRole`)[1].PolicyDocument.Statement;
const actions = (s: Json[]) => s.flatMap((x) => list<string>(x.Action)).sort();
const SECRET_OF: Record<string, string> = {
  Webhook: "ingest",
  Api: "api",
  Processor: "processor",
  Cleanup: "processor",
  Automation: "automation",
};
const DB_USER: Record<string, string> = {
  ingest: "credentialtrack_integration_ingest",
  api: "credentialtrack_integration_api",
  processor: "credentialtrack_integration_processor",
  automation: "credentialtrack_automation",
};

describe("settings", () => {
  it("accepts complete ids", () => {
    assert.deepEqual(settings().subnetIds, CONTEXT.subnetIds.split(","));
    assert.deepEqual(settings({ routeTableIds: "rtb-0123456789abcdef1" }).routeTableIds.length, 1);
  });
  it("names every missing or badly formed value and prints none of them", () => {
    assert.throws(
      () => integrationSettings(() => undefined),
      (e: Error) => Object.keys(CONTEXT).every((name) => e.message.includes(name)),
    );
    const bad: [string, unknown][] = [
      ["vpcId", "sg-0123456789abcdef1"],
      ["subnetIds", "subnet-0123456789abcdef1"],
      ["subnetIds", "subnet-0123456789abcdef1,subnet-0123456789abcdef1"],
      ["databaseHost", "evil.example/x?.rds.amazonaws.com"],
      ["userPoolId", "us-east-1_TestPool1"],
      ["webTaskRoleName", "arn:aws:iam::x:role/y"],
      ["appSgId", 7],
    ];
    for (const [name, value] of bad) {
      assert.throws(
        () => settings({ [name]: value }),
        (e: Error) => e.message.startsWith(`Missing or badly formed: ${name}.`),
        `${name}=${String(value)}`,
      );
    }
  });
});

describe("API Gateway", () => {
  const routes = ofType("AWS::ApiGatewayV2::Route").map(([, r]) => r.Properties);

  it("has exactly the ten planned routes plus the five automation routes; no default, no catch-all, no CORS", () => {
    assert.deepEqual(
      routes.map((r) => r.RouteKey).sort(),
      [...API_ROUTE_KEYS, WEBHOOK_ROUTE_KEY, ...AUTOMATION_ROUTE_KEYS].sort(),
    );
    assert.ok(!JSON.stringify(routes).includes("+}"));
    assert.equal(one("AWS::ApiGatewayV2::Api")[1].CorsConfiguration, undefined);
  });
  it("uses the same routes and scopes as the application code", () => {
    const table = repoFile("src/server/integrations/api/routes.ts").match(
      /API_ROUTES = \{([\s\S]*?)\} as const/,
    )![1];
    const inCode = [...table.matchAll(/"((?:GET|POST|PUT|PATCH|DELETE) [^"]+)":/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(inCode.sort(), [...API_ROUTE_KEYS].sort());
    const scopes = repoFile("src/server/db/schema.ts").match(
      /INTEGRATION_SCOPES = \[([\s\S]*?)\] as const/,
    )![1];
    const names = [...scopes.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(names.sort(), Object.keys(API_SCOPES).sort());
    const server = one("AWS::Cognito::UserPoolResourceServer")[1];
    assert.equal(server.Identifier, "credentialtrack-api");
    assert.equal(server.UserPoolId, CONTEXT.userPoolId);
    assert.deepEqual(
      server.Scopes.map((s: Json) => s.ScopeName).sort(),
      [...names, ...Object.keys(AUTOMATION_SCOPES)].sort(),
    );
  });
  it("uses the same automation routes and scopes as the application code (Stage 15.4)", () => {
    const code = repoFile("src/server/automation/routes.ts");
    const table = code.match(/AUTOMATION_ROUTES = \{([\s\S]*?)\} as const/)![1];
    const inCode = [...table.matchAll(/"((?:GET|POST) [^"]+)":/g)].map((m) => m[1]);
    assert.deepEqual(inCode.sort(), [...AUTOMATION_ROUTE_KEYS].sort());
    const scopes = code.match(/AUTOMATION_SCOPES = \[([\s\S]*?)\] as const/)![1];
    assert.deepEqual(
      [...scopes.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(),
      Object.keys(AUTOMATION_SCOPES).sort(),
    );
    const minutes = repoFile("src/server/integrations/cognito.ts").match(
      /ACCESS_TOKEN_MINUTES = (\d+)/,
    )![1];
    assert.equal(Number(minutes), ACCESS_TOKEN_MINUTES);
  });
  it("one automation app client: client credentials, the two automation scopes, a secret, short tokens", () => {
    const [clientId, client] = one("AWS::Cognito::UserPoolClient", "AutomationClient");
    assert.equal(client.UserPoolId, CONTEXT.userPoolId);
    assert.equal(client.GenerateSecret, true);
    assert.deepEqual(client.AllowedOAuthFlows, ["client_credentials"]);
    assert.equal(client.AllowedOAuthFlowsUserPoolClient, true);
    assert.deepEqual(
      client.AllowedOAuthScopes.map((x: unknown) => JSON.stringify(x)).sort(),
      Object.keys(AUTOMATION_SCOPES)
        .map((scope) =>
          JSON.stringify({
            "Fn::Join": [
              "",
              [{ Ref: one("AWS::Cognito::UserPoolResourceServer")[0] }, `/${scope}`],
            ],
          }),
        )
        .sort(),
    );
    assert.equal(client.AccessTokenValidity, ACCESS_TOKEN_MINUTES);
    assert.equal(client.TokenValidityUnits.AccessToken, "minutes");
    assert.equal(client.EnableTokenRevocation, true);
    assert.equal(client.CallbackURLs, undefined);
    assert.equal(ofType("AWS::Cognito::UserPoolClient").length, 1);
    // The authorizer and the Automation Lambda know this client; no output shows its secret.
    for (const name of ["Authorizer", "Automation"]) {
      assert.deepEqual(fn(name).Environment.Variables.AUTOMATION_COGNITO_CLIENT_ID, {
        Ref: clientId,
      });
    }
    assert.doesNotMatch(JSON.stringify(dev.Outputs), /ClientSecret|AutomationClient/);
  });
  it("checks the token on every route except the webhook", () => {
    const [authorizerId] = one("AWS::ApiGatewayV2::Authorizer");
    for (const r of routes) {
      if (r.RouteKey === WEBHOOK_ROUTE_KEY) {
        assert.equal(r.AuthorizationType, "NONE");
        assert.equal(r.AuthorizerId, undefined);
      } else {
        assert.equal(r.AuthorizationType, "CUSTOM", r.RouteKey);
        assert.deepEqual(r.AuthorizerId, { Ref: authorizerId }, r.RouteKey);
      }
    }
  });
  it("sends webhooks to the webhook Lambda, automation to the Automation Lambda, the rest to the API Lambda", () => {
    for (const r of routes) {
      const integrationId = r.Target["Fn::Join"][1][1].Ref;
      const uri = dev.Resources[integrationId].Properties.IntegrationUri["Fn::GetAtt"][0];
      const expected =
        r.RouteKey === WEBHOOK_ROUTE_KEY
          ? /^Webhook/
          : r.RouteKey.includes(" /automation/")
            ? /^Automation/
            : /^Api/;
      assert.match(uri, expected, r.RouteKey);
      assert.equal(dev.Resources[integrationId].Properties.PayloadFormatVersion, "2.0");
    }
  });
  it("the authorizer has no identity sources and no cache, and answers in the simple format", () => {
    const a = one("AWS::ApiGatewayV2::Authorizer")[1];
    assert.deepEqual(a.IdentitySource, []);
    assert.equal(a.AuthorizerResultTtlInSeconds, 0);
    assert.equal(a.EnableSimpleResponses, true);
    assert.equal(a.AuthorizerPayloadFormatVersion, "2.0");
  });
  it("limits requests and logs no path values, query strings, headers or tokens", () => {
    const stage = one("AWS::ApiGatewayV2::Stage")[1];
    assert.deepEqual(stage.DefaultRouteSettings, {
      ThrottlingBurstLimit: 40,
      ThrottlingRateLimit: 20,
    });
    // Stage 15.4: 10 requests/second, burst 20 on each automation route, and on no other route.
    assert.deepEqual(Object.keys(stage.RouteSettings).sort(), [...AUTOMATION_ROUTE_KEYS].sort());
    for (const settings of Object.values(stage.RouteSettings) as Json[]) {
      assert.deepEqual(settings, {
        ThrottlingBurstLimit: AUTOMATION_THROTTLE.burstLimit,
        ThrottlingRateLimit: AUTOMATION_THROTTLE.rateLimit,
      });
    }
    assert.deepEqual(AUTOMATION_THROTTLE, { rateLimit: 10, burstLimit: 20 });
    const [stageId] = one("AWS::ApiGatewayV2::Stage");
    for (const [routeId, route] of ofType("AWS::ApiGatewayV2::Route")) {
      if (route.Properties.RouteKey.includes(" /automation/")) {
        assert.ok(list(dev.Resources[stageId].DependsOn).includes(routeId), routeId);
      }
    }
    const format = JSON.parse(stage.AccessLogSettings.Format);
    assert.equal(format.requestId, "$context.requestId");
    assert.doesNotMatch(
      stage.AccessLogSettings.Format,
      /context\.(path|rawPath|protocol)|querystring|header|claims|token|principal/i,
    );
  });
});

describe("rights", () => {
  it("each Lambda reads exactly its own database password", () => {
    for (const [prefix, role] of Object.entries(SECRET_OF)) {
      const [secretId] = one("AWS::SecretsManager::Secret", `${role}DbPassword`);
      const reads = statements(prefix).filter((s) =>
        list<string>(s.Action).some((a) => a.startsWith("secretsmanager:")),
      );
      assert.equal(reads.length, 1, prefix);
      assert.equal(reads[0].Action, "secretsmanager:GetSecretValue");
      assert.deepEqual(reads[0].Resource, { Ref: secretId });
      const env = fn(prefix).Environment.Variables;
      assert.deepEqual(env.DB_SECRET_ARN, { Ref: secretId });
      assert.match(env.DATABASE_URL, new RegExp(`^postgres://${DB_USER[role]}@`));
      assert.match(env.DATABASE_URL, /sslmode=verify-full/);
    }
  });
  it("gives every role exactly the planned actions", () => {
    const secret = "secretsmanager:GetSecretValue";
    const edge = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"];
    assert.deepEqual(actions(statements("Webhook")), [...edge, "kms:Decrypt", secret]);
    assert.deepEqual(actions(statements("Api")), ["dynamodb:UpdateItem", secret]);
    assert.deepEqual(actions(statements("Processor")), [secret]);
    assert.deepEqual(actions(statements("Cleanup")), [secret]);
    assert.deepEqual(actions(statements("Automation")), [
      "dynamodb:UpdateItem",
      "kms:Decrypt",
      secret,
    ]);
    // The authorizer: the AWS policy for writing logs, and nothing else.
    const own = ofType("AWS::IAM::Policy").filter(([id]) => id.startsWith("Authorizer"));
    assert.deepEqual(own, []);
    const role = one("AWS::IAM::Role", "Authorizer")[1];
    assert.equal(role.ManagedPolicyArns.length, 1);
    assert.match(JSON.stringify(role.ManagedPolicyArns), /AWSLambdaBasicExecutionRole/);
  });
  it("the API and Automation Lambdas change rate counters only", () => {
    for (const name of ["Api", "Automation"]) {
      const counters = statements(name).find((s) => s.Sid === "RateCounters")!;
      assert.deepEqual(counters.Condition, {
        "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["RL#*"] },
      });
    }
  });
  it("the Automation Lambda decrypts outgoing webhook secrets only, with the full context", () => {
    const open = statements("Automation").find((s) => s.Sid === "DecryptOutgoingSecrets")!;
    const [keyId] = one("AWS::KMS::Key");
    assert.equal(open.Action, "kms:Decrypt");
    assert.deepEqual(open.Resource, { "Fn::GetAtt": [keyId, "Arn"] });
    const inCode = repoFile("src/server/integrations/kms.ts").match(
      /OUTGOING_CONTEXT_KEYS = \[([\s\S]*?)\] as const/,
    )![1];
    const names = [...inCode.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    const c = open.Condition;
    assert.deepEqual(c["ForAllValues:StringEquals"]["kms:EncryptionContextKeys"].sort(), names);
    assert.deepEqual(c.StringEquals, {
      "kms:EncryptionContext:app": "credentialtrack",
      "kms:EncryptionContext:purpose": "outgoing-webhook-signing-secret",
    });
    const present = [...Object.keys(c.StringEquals), ...Object.keys(c.Null)]
      .map((k) => k.replace("kms:EncryptionContext:", ""))
      .sort();
    assert.deepEqual(present, names);
    assert.ok(Object.values(c.Null).every((v) => v === "false"));
    assert.equal(fn("Automation").Timeout, 30);
  });
  it("has no wildcard action or resource in any role", () => {
    for (const [id, policy] of ofType("AWS::IAM::Policy")) {
      for (const s of policy.Properties.PolicyDocument.Statement as Json[]) {
        assert.ok(!list<string>(s.Action).some((a) => a.includes("*")), id);
        assert.ok(!list(s.Resource).some((r) => JSON.stringify(r).includes("*")), id);
      }
    }
  });
  it("decrypts inbound secrets only in the webhook Lambda, creates only in the web container, both with the full context", () => {
    const web = one("AWS::IAM::Policy", "WebTaskPolicy")[1];
    assert.deepEqual(web.Roles, [CONTEXT.webTaskRoleName]);
    const seal = web.PolicyDocument.Statement.find((s: Json) => s.Sid === "SealSigningSecrets");
    const open = statements("Webhook").find((s) => s.Sid === "DecryptSigningSecrets")!;
    assert.equal(seal.Action, "kms:GenerateDataKey");
    assert.equal(open.Action, "kms:Decrypt");
    const [keyId, key] = one("AWS::KMS::Key");
    assert.equal(key.EnableKeyRotation, true);
    // The five keys of the application code: all of them, and no other.
    const inCode = repoFile("src/server/integrations/kms.ts").match(
      /CONTEXT_KEYS = \[([\s\S]*?)\] as const/,
    )![1];
    const names = [...inCode.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    for (const s of [seal, open]) {
      assert.deepEqual(s.Resource, { "Fn::GetAtt": [keyId, "Arn"] });
      const c = s.Condition;
      assert.deepEqual(c["ForAllValues:StringEquals"]["kms:EncryptionContextKeys"].sort(), names);
      assert.deepEqual(c.StringEquals, {
        "kms:EncryptionContext:app": "credentialtrack",
        "kms:EncryptionContext:purpose": "webhook-signing-secret",
      });
      const present = [...Object.keys(c.StringEquals), ...Object.keys(c.Null)]
        .map((k) => k.replace("kms:EncryptionContext:", ""))
        .sort();
      assert.deepEqual(present, names);
      assert.ok(Object.values(c.Null).every((v) => v === "false"));
    }
  });
  it("the web container also seals OUTGOING webhook secrets: GenerateDataKey only, the full outgoing context", () => {
    const web = one("AWS::IAM::Policy", "WebTaskPolicy")[1];
    const all = web.PolicyDocument.Statement as Json[];
    // Exactly three statements: seal inbound, seal outgoing, manage app clients.
    assert.deepEqual(all.map((s) => s.Sid).sort(), [
      "ManageApiClients",
      "SealOutgoingSigningSecrets",
      "SealSigningSecrets",
    ]);
    // The web container never decrypts, and every KMS right is GenerateDataKey on the one key.
    const [keyId] = one("AWS::KMS::Key");
    for (const s of all) {
      for (const action of list<string>(s.Action)) {
        assert.ok(!/^kms:/.test(action) || action === "kms:GenerateDataKey", action);
      }
      if (list<string>(s.Action).some((a) => a.startsWith("kms:"))) {
        assert.deepEqual(s.Resource, { "Fn::GetAtt": [keyId, "Arn"] }, s.Sid);
      }
    }
    const seal = all.find((s) => s.Sid === "SealOutgoingSigningSecrets")!;
    assert.equal(seal.Action, "kms:GenerateDataKey");
    // Same five keys as the application code (src/server/integrations/kms.ts), and no other.
    const inCode = repoFile("src/server/integrations/kms.ts").match(
      /OUTGOING_CONTEXT_KEYS = \[([\s\S]*?)\] as const/,
    )![1];
    const names = [...inCode.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    const c = seal.Condition;
    assert.deepEqual(c["ForAllValues:StringEquals"]["kms:EncryptionContextKeys"].sort(), names);
    assert.deepEqual(c.StringEquals, {
      "kms:EncryptionContext:app": "credentialtrack",
      "kms:EncryptionContext:purpose": "outgoing-webhook-signing-secret",
    });
    const present = [...Object.keys(c.StringEquals), ...Object.keys(c.Null)]
      .map((k) => k.replace("kms:EncryptionContext:", ""))
      .sort();
    assert.deepEqual(present, names);
    assert.ok(Object.values(c.Null).every((v) => v === "false"));
    // The SAME condition the Automation Lambda decrypts under: what the web seals, it can open.
    const open = statements("Automation").find((s) => s.Sid === "DecryptOutgoingSecrets")!;
    assert.deepEqual(seal.Condition, open.Condition);
    // The inbound statement keeps the inbound purpose (the two are never mixed).
    const inbound = all.find((s) => s.Sid === "SealSigningSecrets")!;
    assert.equal(
      inbound.Condition.StringEquals["kms:EncryptionContext:purpose"],
      "webhook-signing-secret",
    );
  });
  it("the web container manages app clients of this user pool only, and cannot list them", () => {
    const s = one("AWS::IAM::Policy", "WebTaskPolicy")[1].PolicyDocument.Statement.find(
      (x: Json) => x.Sid === "ManageApiClients",
    );
    assert.equal(list(s.Resource).length, 1);
    assert.match(JSON.stringify(s.Resource), /userpool\/ap-southeast-2_TestPool1/);
    assert.ok(!s.Action.includes("cognito-idp:ListUserPoolClients"));
    assert.ok(!s.Action.includes("cognito-idp:DescribeUserPoolClient"));
  });
  it("only API Gateway and EventBridge may start a Lambda, each from its own address", () => {
    for (const [id, p] of ofType("AWS::Lambda::Permission")) {
      const target = p.Properties.FunctionName["Fn::GetAtt"][0] as string;
      const byTimer = /^(Processor|Cleanup)/.test(target);
      assert.equal(
        p.Properties.Principal,
        byTimer ? "events.amazonaws.com" : "apigateway.amazonaws.com",
        id,
      );
      assert.ok(p.Properties.SourceArn, id);
    }
  });
});

describe("network", () => {
  it("database, secret and KMS ports are open to the new group only; KMS also to the app", () => {
    const [lambdaSg] = one("AWS::EC2::SecurityGroup", "LambdaSg");
    const [kmsSg] = one("AWS::EC2::SecurityGroup", "KmsEndpointSg");
    const from = (id: string) => ({ "Fn::GetAtt": [id, "GroupId"] });
    const rules = ofType("AWS::EC2::SecurityGroupIngress").map(([, r]) => [
      r.Properties.GroupId,
      r.Properties.FromPort,
      r.Properties.ToPort,
      r.Properties.SourceSecurityGroupId,
    ]);
    assert.deepEqual(rules, [
      [CONTEXT.databaseSgId, 5432, 5432, from(lambdaSg)],
      [CONTEXT.secretsEndpointSgId, 443, 443, from(lambdaSg)],
      [from(kmsSg), 443, 443, from(lambdaSg)],
      [from(kmsSg), 443, 443, CONTEXT.appSgId],
    ]);
    for (const [id, g] of ofType("AWS::EC2::SecurityGroup")) {
      assert.equal(g.Properties.SecurityGroupIngress, undefined, id); // nothing from the internet
    }
  });
  it("the endpoints reach only our key and our table; KMS in one zone", () => {
    const [, kmsEndpoint] = one("AWS::EC2::VPCEndpoint", "KmsEndpoint");
    assert.equal(kmsEndpoint.SubnetIds.length, 1);
    assert.equal(kmsEndpoint.PrivateDnsEnabled, true);
    const [, dynamo] = one("AWS::EC2::VPCEndpoint", "DynamoDbEndpoint");
    assert.equal(dynamo.VpcEndpointType, "Gateway");
    assert.deepEqual(dynamo.RouteTableIds, CONTEXT.routeTableIds.split(","));
    for (const e of [kmsEndpoint, dynamo]) {
      for (const s of e.PolicyDocument.Statement)
        assert.ok(s.Resource["Fn::GetAtt"], "one resource");
    }
  });
  it("the app containers are allowed before the KMS endpoint takes over its name", () => {
    const [id] = one("AWS::EC2::VPCEndpoint", "KmsEndpoint");
    assert.ok(dev.Resources[id].DependsOn.includes("KmsFromApp"));
  });
  it("all Lambdas but the authorizer run in the private subnets", () => {
    for (const name of FUNCTIONS) {
      const subnets = fn(name).VpcConfig?.SubnetIds;
      assert.deepEqual(subnets, name === "Authorizer" ? undefined : CONTEXT.subnetIds.split(","));
    }
  });
});

describe("limits and schedules", () => {
  it("stays within the connection limits of the database roles", () => {
    const bootstrap = repoFile("scripts/db/bootstrap.mts");
    const limit = (role: string) =>
      Number(
        new RegExp(`\\["credentialtrack_integration_${role}", "[A-Z_]+", (\\d+)\\]`).exec(
          bootstrap,
        )![1],
      );
    assert.ok(CONCURRENCY.webhook * 2 <= limit("ingest"));
    assert.ok(CONCURRENCY.api * 2 <= limit("api"));
    assert.ok(CONCURRENCY.processor + CONCURRENCY.cleanup <= limit("processor"));
    const automationLimit = Number(/AUTOMATION_CONNECTION_LIMIT = (\d+)/.exec(bootstrap)![1]);
    assert.ok(CONCURRENCY.automation * 2 <= automationLimit);
    assert.equal(fn("Automation").ReservedConcurrentExecutions, CONCURRENCY.automation);
    const reserved = (name: string) => fn(name).ReservedConcurrentExecutions;
    assert.deepEqual(
      [reserved("Webhook"), reserved("Api"), reserved("Processor"), reserved("Cleanup")],
      [CONCURRENCY.webhook, CONCURRENCY.api, CONCURRENCY.processor, CONCURRENCY.cleanup],
    );
  });
  it("runs the processor every minute and the clean-up every hour, without retries", () => {
    for (const [prefix, rate] of [
      ["Processor", "rate(1 minute)"],
      ["Cleanup", "rate(1 hour)"],
    ]) {
      const rule = one("AWS::Events::Rule", prefix)[1];
      assert.equal(rule.ScheduleExpression, rate);
      assert.equal(rule.Targets.length, 1);
      assert.equal(rule.Targets[0].RetryPolicy.MaximumRetryAttempts, 0);
      const config = one("AWS::Lambda::EventInvokeConfig", prefix)[1];
      assert.equal(config.MaximumRetryAttempts, 0);
    }
  });
  it("the API and webhook Lambdas stop before API Gateway gives up", () => {
    for (const name of ["Webhook", "Api"]) assert.ok(fn(name).Timeout < 30, name);
  });
  it("the edge table is on demand and removes old items", () => {
    const table = one("AWS::DynamoDB::Table")[1];
    assert.equal(table.BillingMode, "PAY_PER_REQUEST");
    assert.deepEqual(table.KeySchema, [{ AttributeName: "pk", KeyType: "HASH" }]);
    assert.deepEqual(table.TimeToLiveSpecification, { AttributeName: "expiresAt", Enabled: true });
  });
  it("every Lambda has its settings, its own log group and one month of logs", () => {
    const want: Record<string, string[]> = {
      Webhook: ["INTEGRATIONS_AWS_REGION", "INTEGRATIONS_EDGE_TABLE", "INTEGRATIONS_KMS_KEY_ARN"],
      Api: ["INTEGRATIONS_AWS_REGION", "INTEGRATIONS_EDGE_DRIVER", "INTEGRATIONS_EDGE_TABLE"],
      Processor: ["DATABASE_URL"],
      Cleanup: ["DATABASE_URL"],
      Automation: [
        "INTEGRATIONS_AWS_REGION",
        "INTEGRATIONS_EDGE_DRIVER",
        "INTEGRATIONS_EDGE_TABLE",
        "INTEGRATIONS_KMS_KEY_ARN",
        "AUTOMATION_COGNITO_CLIENT_ID",
      ],
      Authorizer: ["INTEGRATIONS_AWS_REGION", "INTEGRATIONS_COGNITO_USER_POOL_ID"],
    };
    for (const name of FUNCTIONS) {
      const f = fn(name);
      for (const key of want[name]) assert.ok(f.Environment.Variables[key], `${name} ${key}`);
      assert.equal(f.Environment.Variables.NODE_ENV, "production");
      assert.ok(f.LoggingConfig.LogGroup.Ref, name);
    }
    for (const [id, g] of ofType("AWS::Logs::LogGroup")) {
      assert.equal(g.Properties.RetentionInDays, 30, id);
    }
  });
});

describe("what a template must not contain", () => {
  it("no password, token or account number", () => {
    const text = JSON.stringify(dev);
    assert.doesNotMatch(text, /PGPASSWORD|whsec_|eyJ|postgres:\/\/[^"@]*:[^"@]*@/);
    assert.doesNotMatch(text, /\b\d{12}\b/);
    for (const [, s] of ofType("AWS::SecretsManager::Secret")) {
      assert.equal(s.Properties.SecretString, undefined);
      assert.equal(s.Properties.GenerateSecretString.PasswordLength, 32);
    }
  });
  it("no account number in the infrastructure code", () => {
    for (const dir of ["lib", "bin"]) {
      for (const file of readdirSync(path.join(__dirname, "..", dir))) {
        assert.doesNotMatch(repoFile("infra", dir, file), /\b\d{12}\b/, file);
      }
    }
  });
  const KEPT = {
    "AWS::KMS::Key": 1,
    "AWS::SecretsManager::Secret": 4,
    "AWS::Logs::LogGroup": 6,
    "AWS::Cognito::UserPoolResourceServer": 1,
  };
  it("dev (the live environment) and prod keep the key, passwords, logs and resource server", () => {
    assert.deepEqual([...RETAINED_STAGES].sort(), ["dev", "prod"]);
    for (const stage of RETAINED_STAGES) {
      const t = stage === "dev" ? dev : synth(stage);
      for (const [type, count] of Object.entries(KEPT)) {
        const found = ofType(type, t);
        assert.equal(found.length, count, `${stage} ${type}`);
        for (const [id, r] of found) {
          assert.equal(r.DeletionPolicy, "Retain", `${stage} ${id}`);
          assert.equal(r.UpdateReplacePolicy, "Retain", `${stage} ${id}`);
        }
      }
      // Retained, never scheduled for deletion; it keeps rotating.
      assert.equal(one("AWS::KMS::Key", "", t)[1].EnableKeyRotation, true);
      // The log groups keep their 30 days.
      for (const [id, r] of ofType("AWS::Logs::LogGroup", t)) {
        assert.equal(r.Properties.RetentionInDays, 30, id);
      }
      // The resource server keeps its name and all eight scopes (6 API + 2 automation).
      const server = one("AWS::Cognito::UserPoolResourceServer", "", t)[1];
      assert.equal(server.Identifier, "credentialtrack-api");
      assert.deepEqual(server.Scopes.map((s: Json) => s.ScopeName).sort(), [
        "automation.jobs",
        "automation.webhooks",
        "certificates.read",
        "enrollments.read",
        "enrollments.write",
        "events.read",
        "events.replay",
        "members.read",
      ]);
      // The edge table only holds counters and recent ids: always deleted with the stack.
      const [, table] = ofType("AWS::DynamoDB::Table", t)[0];
      assert.equal(table.DeletionPolicy, "Delete", stage);
      // The automation app client is NOT retained (recreated: runbook Section 10).
      const [, client] = ofType("AWS::Cognito::UserPoolClient", t)[0];
      assert.equal(client.DeletionPolicy, undefined, stage);
    }
  });
  // The import after a deletion maps THESE logical ids (docs/integration-runbook.md Section 9; the
  // 2026-12-20 recovery rehearsal imported exactly these 12). Renaming a construct changes its id
  // and silently breaks the recovery: change this list only together with the runbook.
  const RETAINED_LOGICAL_IDS = [
    "AccessLogs8B620ECA",
    "ApiLogs3D05D88B",
    "AuthorizerLogsBA5DABC9",
    "AutomationLogsA36F3564",
    "ProcessorLogs811939FE",
    "ResourceServerF27E5189",
    "SigningSecretsKey364FEA75",
    "WebhookLogs0B55926B",
    "apiDbPassword8A3275B5",
    "automationDbPassword5B2018CB",
    "ingestDbPassword67EFA48A",
    "processorDbPassword99554B28",
  ];
  it("the 12 retained resources keep the logical ids the recovery import maps", () => {
    for (const stage of RETAINED_STAGES) {
      const t = stage === "dev" ? dev : synth(stage);
      const retained = Object.entries(t.Resources as Json)
        .filter(([, r]) => (r as Json).DeletionPolicy === "Retain")
        .map(([id]) => id)
        .sort();
      assert.deepEqual(retained, RETAINED_LOGICAL_IDS, stage);
    }
    // ...and the same ids exist (deleted with the stack) in every other stage.
    const other = synth("test");
    for (const id of RETAINED_LOGICAL_IDS) assert.ok(other.Resources[id], id);
    // The import identifies them by these fixed names (the key by its id, the server by pool + name).
    const props = (id: string) => (dev.Resources[id] as Json).Properties;
    assert.equal(props("ResourceServerF27E5189").Identifier, "credentialtrack-api");
    for (const role of ["ingest", "api", "processor"]) {
      const id = RETAINED_LOGICAL_IDS.find((x) => x.startsWith(`${role}DbPassword`))!;
      assert.equal(props(id).Name, `credentialtrack/dev/db-integration-${role}`);
    }
    assert.equal(props("automationDbPassword5B2018CB").Name, "credentialtrack/dev/db-automation");
    const logNames = RETAINED_LOGICAL_IDS.filter((id) => /Logs[0-9A-F]{8}$/.test(id)).map(
      (id) => props(id).LogGroupName,
    );
    assert.deepEqual(logNames.sort(), [
      "/credentialtrack/dev/automation-api",
      "/credentialtrack/dev/event-processor",
      "/credentialtrack/dev/external-api",
      "/credentialtrack/dev/integration-authorizer",
      "/credentialtrack/dev/integrations-access",
      "/credentialtrack/dev/webhook-ingest",
    ]);
  });
  it("databasePasswordSecretName gives the names the stack creates (the App stack reads the same)", () => {
    for (const role of DATABASE_PASSWORD_ROLES) {
      const [, secret] = one("AWS::SecretsManager::Secret", `${role}DbPassword`);
      assert.equal(secret.Name, databasePasswordSecretName("dev", role), role);
    }
  });
  it("other stages delete everything with the stack", () => {
    const other = synth("test");
    for (const type of Object.keys(KEPT)) {
      for (const [id, r] of ofType(type, other)) assert.equal(r.DeletionPolicy, "Delete", id);
    }
  });
});
