import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { AccessLogFormat } from "aws-cdk-lib/aws-apigateway";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import {
  HttpLambdaAuthorizer,
  HttpLambdaResponseType,
} from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import type { IntegrationSettings } from "./integration-settings";
import { appFunction, type AppFunctionProps, type LambdaCodeMode } from "./lambda-code";

/**
 * The routes of the external API, all behind the authorizer. Same list as API_ROUTES in
 * src/server/integrations/api/routes.ts (a test compares them). No default and no catch-all route:
 * anything else gets 404 from API Gateway and never reaches our code.
 */
export const API_ROUTE_KEYS = [
  "GET /v1/me",
  "GET /v1/events",
  "GET /v1/events/{eventId}",
  "POST /v1/events/{eventId}/replay",
  "GET /v1/members",
  "GET /v1/enrollments",
  "POST /v1/enrollments",
  "GET /v1/certificates",
  "GET /v1/certificates/{certificateId}",
] as const;
/**
 * Stage 15.4: the Automation API (n8n). Same list as AUTOMATION_ROUTES in
 * src/server/automation/routes.ts (a test compares them). Behind the same authorizer, which lets
 * only the one automation app client through here (and keeps it off the routes above).
 */
export const AUTOMATION_ROUTE_KEYS = [
  "GET /automation/v1/health",
  "POST /automation/v1/jobs/{job}/run",
  "POST /automation/v1/webhook-deliveries/claim",
  "POST /automation/v1/webhook-deliveries/{deliveryId}/result",
  "POST /automation/v1/workflow-errors",
] as const;
/** API Gateway throttling of each automation route (design 6: 10 requests/second, burst 20). */
export const AUTOMATION_THROTTLE = { rateLimit: 10, burstLimit: 20 } as const;
/** No authorizer: the Lambda checks the signature of every webhook itself. */
export const WEBHOOK_ROUTE_KEY = "POST /v1/webhooks/{integrationId}";

/** Same list as INTEGRATION_SCOPES in src/server/db/schema.ts (a test compares them). */
export const API_SCOPES: Record<string, string> = {
  "events.read": "Read the status of webhook events",
  "events.replay": "Ask for a failed event to be processed again",
  "members.read": "List the members of the organization",
  "enrollments.read": "List cohort enrollments",
  "enrollments.write": "Enroll members in cohorts",
  "certificates.read": "List issued certificates",
};
/** Same list as AUTOMATION_SCOPES in src/server/automation/routes.ts (a test compares them). */
export const AUTOMATION_SCOPES: Record<string, string> = {
  "automation.jobs": "Platform automation: start scheduled jobs and report workflow errors",
  "automation.webhooks":
    "Platform automation: claim outgoing webhook deliveries and report results",
};
const RESOURCE_SERVER = "credentialtrack-api";
/** Same as ACCESS_TOKEN_MINUTES in src/server/integrations/cognito.ts (the authorizer checks it). */
export const ACCESS_TOKEN_MINUTES = 15;

/**
 * How many copies of each Lambda may run at once. Every copy holds one database connection, and the
 * roles allow 10 (webhooks), 10 (API) and 2 (processor and clean-up together) connections
 * (scripts/db/bootstrap.mts). The first two stay at half, so that old and new copies fit side by
 * side during a deployment. Stage 15.4: the automation role allows 5 connections; 2 copies.
 */
export const CONCURRENCY = { webhook: 5, api: 5, processor: 1, cleanup: 1, automation: 2 } as const;

/** The encryption context of a signing secret (src/server/integrations/kms.ts). */
const CONTEXT_KEYS = ["app", "purpose", "organizationId", "integrationId", "secretId"];
/** The call must name our app and purpose, all five keys, and no other key. */
const SIGNING_SECRET_CONTEXT = {
  StringEquals: {
    "kms:EncryptionContext:app": "credentialtrack",
    "kms:EncryptionContext:purpose": "webhook-signing-secret",
  },
  Null: {
    "kms:EncryptionContext:organizationId": "false",
    "kms:EncryptionContext:integrationId": "false",
    "kms:EncryptionContext:secretId": "false",
  },
  "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": CONTEXT_KEYS },
};
/** Stage 15.4: an OUTGOING webhook secret (src/server/integrations/kms.ts, other purpose). */
const OUTGOING_CONTEXT_KEYS = ["app", "purpose", "organizationId", "endpointId", "secretId"];
const OUTGOING_SECRET_CONTEXT = {
  StringEquals: {
    "kms:EncryptionContext:app": "credentialtrack",
    "kms:EncryptionContext:purpose": "outgoing-webhook-signing-secret",
  },
  Null: {
    "kms:EncryptionContext:organizationId": "false",
    "kms:EncryptionContext:endpointId": "false",
    "kms:EncryptionContext:secretId": "false",
  },
  "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": OUTGOING_CONTEXT_KEYS },
};

/**
 * Stages whose signing key, database passwords, log groups and Cognito resource server outlive the
 * stack (DeletionPolicy and UpdateReplacePolicy Retain). "dev" is the live environment with the
 * production database (decided 2026-12-20). After a deletion, a new deployment must import them
 * (`cdk import`, docs/integration-runbook.md Section 9): the passwords, log groups and resource
 * server have fixed names, and the sealed signing secrets need the SAME key. The automation app
 * client is not retained. Other stages delete everything.
 */
export const RETAINED_STAGES: readonly string[] = ["dev", "prod"];

/** The four database roles whose passwords this stack creates (scripts/db/bootstrap.mts). */
export const DATABASE_PASSWORD_ROLES = ["ingest", "api", "processor", "automation"] as const;
export type DatabasePasswordRole = (typeof DATABASE_PASSWORD_ROLES)[number];

/**
 * The fixed Secrets Manager name of a role's password. The App stack's migration task reads the
 * same names (CT_INTEGRATION_*_DB_PASSWORD, CT_AUTOMATION_DB_PASSWORD), so they are defined once.
 */
export function databasePasswordSecretName(stage: string, role: DatabasePasswordRole): string {
  return role === "automation"
    ? `credentialtrack/${stage}/db-automation`
    : `credentialtrack/${stage}/db-integration-${role}`;
}

export interface IntegrationStackProps extends StackProps {
  stage: string;
  settings: IntegrationSettings;
  lambdaCode: LambdaCodeMode;
}

/**
 * Webhooks, external API and event processor (Stage 13.8). Code only until a deployment is approved.
 *
 *   sender  -> API Gateway -> webhook Lambda -> PostgreSQL (+ KMS, DynamoDB)
 *   client  -> API Gateway -> authorizer -> API Lambda -> PostgreSQL (+ DynamoDB)
 *   EventBridge -> processor (every minute) and clean-up (every hour) -> PostgreSQL
 *   n8n     -> API Gateway -> authorizer -> Automation Lambda -> PostgreSQL (+ DynamoDB, KMS)
 *              (Stage 15.4: one platform app client, client credentials, two automation scopes)
 *
 * The Lambdas run in the isolated subnets: no internet, no NAT gateway. Each one has its own role
 * and its own database password. The authorizer runs outside the VPC and may only write logs.
 */
export class IntegrationStack extends Stack {
  constructor(scope: Construct, id: string, props: IntegrationStackProps) {
    super(scope, id, props);
    const { stage, settings, lambdaCode } = props;
    // Key, passwords, logs and the resource server only. The edge table (rate counters and recent
    // ids) and the automation app client are always deleted.
    const removalPolicy = RETAINED_STAGES.includes(stage)
      ? RemovalPolicy.RETAIN
      : RemovalPolicy.DESTROY;

    // ------------------------------------------------------------- network
    const vpc = ec2.Vpc.fromVpcAttributes(this, "Vpc", {
      vpcId: settings.vpcId,
      availabilityZones: settings.subnetIds.map((_, i) => `zone-${i + 1}`), // not used anywhere
      isolatedSubnetIds: settings.subnetIds,
    });
    const lambdaSg = new ec2.SecurityGroup(this, "LambdaSg", {
      vpc,
      allowAllOutbound: false,
      description: "Integration Lambdas: PostgreSQL, and HTTPS to the VPC endpoints only",
    });
    const databaseSg = ec2.SecurityGroup.fromSecurityGroupId(this, "DbSg", settings.databaseSgId, {
      mutable: false,
    });
    lambdaSg.addEgressRule(databaseSg, ec2.Port.tcp(5432), "PostgreSQL");
    // The isolated subnets have no route to the internet: this reaches the VPC endpoints only.
    lambdaSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "VPC endpoints");

    const endpointSg = new ec2.SecurityGroup(this, "KmsEndpointSg", {
      vpc,
      allowAllOutbound: false,
      description: "KMS endpoint: HTTPS from the integration Lambdas and the app containers",
    });
    const allow = (name: string, groupId: string, port: number, from: string, why: string) =>
      new ec2.CfnSecurityGroupIngress(this, name, {
        groupId,
        ipProtocol: "tcp",
        fromPort: port,
        toPort: port,
        sourceSecurityGroupId: from,
        description: why,
      });
    const lambdaSgId = lambdaSg.securityGroupId;
    const rules = [
      allow("DbFromLambdas", settings.databaseSgId, 5432, lambdaSgId, "From the integrations"),
      allow(
        "SecretsFromLambdas",
        settings.secretsEndpointSgId,
        443,
        lambdaSgId,
        "From the integrations",
      ),
      allow("KmsFromLambdas", endpointSg.securityGroupId, 443, lambdaSgId, "From the integrations"),
    ];
    // Its private name applies to the whole VPC, so the web container uses this endpoint too.
    const kmsFromApp = allow(
      "KmsFromApp",
      endpointSg.securityGroupId,
      443,
      settings.appSgId,
      "From the app containers",
    );

    // ------------------------------------------------- encryption key, edge table
    const key = new kms.Key(this, "SigningSecretsKey", {
      description: `CredentialTrack ${stage}: webhook signing secrets`,
      enableKeyRotation: true,
      pendingWindow: Duration.days(30),
      removalPolicy,
    });
    const kmsEndpoint = new ec2.InterfaceVpcEndpoint(this, "KmsEndpoint", {
      vpc,
      service: ec2.InterfaceVpcEndpointAwsService.KMS,
      // ONE zone (cost). Without it, uncached keys give 503 and the sender tries again.
      subnets: { subnets: [vpc.isolatedSubnets[0]] },
      securityGroups: [endpointSg],
      privateDnsEnabled: true,
      open: false,
    });
    kmsEndpoint.node.addDependency(kmsFromApp); // never a moment in which the app is locked out
    kmsEndpoint.addToPolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()],
        actions: ["kms:Decrypt", "kms:GenerateDataKey"],
        resources: [key.keyArn],
      }),
    );

    // Rate counters and recent delivery ids only: nothing here is worth keeping.
    const table = new dynamodb.Table(this, "EdgeTable", {
      tableName: `credentialtrack-${stage}-integration-edge`,
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      removalPolicy: RemovalPolicy.DESTROY,
    });
    new ec2.CfnVPCEndpoint(this, "DynamoDbEndpoint", {
      vpcId: settings.vpcId,
      serviceName: `com.amazonaws.${this.region}.dynamodb`,
      vpcEndpointType: "Gateway",
      routeTableIds: settings.routeTableIds,
      policyDocument: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            principals: [new iam.AnyPrincipal()],
            actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"],
            resources: [table.tableArn],
          }),
        ],
      }),
    });

    // ------------------------------------------------------------ functions
    const logGroup = (id: string, name: string) =>
      new logs.LogGroup(this, id, {
        logGroupName: `/credentialtrack/${stage}/${name}`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy,
      });
    const common = {
      NODE_ENV: "production",
      NODE_OPTIONS: "--enable-source-maps",
      LOG_FORMAT: "json",
    };
    /** The database settings of one role, and the right to read exactly its password. */
    const databaseAccess = (role: DatabasePasswordRole) => {
      const user =
        role === "automation"
          ? "credentialtrack_automation"
          : `credentialtrack_integration_${role}`;
      const password = new secretsmanager.Secret(this, `${role}DbPassword`, {
        secretName: databasePasswordSecretName(stage, role),
        description: `Password of ${user}`,
        generateSecretString: { passwordLength: 32, excludePunctuation: true },
        removalPolicy,
      });
      new CfnOutput(this, `${role}DbPasswordArn`, { value: password.secretArn });
      return {
        environment: {
          DATABASE_URL:
            `postgres://${user}@${settings.databaseHost}:5432/` +
            "credentialtrack?sslmode=verify-full&sslrootcert=/var/runtime/ca-cert.pem",
          DB_SECRET_ARN: password.secretArn,
        },
        statement: new iam.PolicyStatement({
          sid: "DatabasePassword",
          actions: ["secretsmanager:GetSecretValue"],
          resources: [password.secretArn],
        }),
      };
    };
    const inVpc = (
      id: string,
      access: ReturnType<typeof databaseAccess>,
      fn: Pick<AppFunctionProps, "entry" | "handler" | "description" | "memorySize" | "timeout"> & {
        concurrency: number;
        environment?: Record<string, string>;
        logGroup: logs.ILogGroup;
        statements?: iam.PolicyStatement[];
      },
    ) => {
      const created = appFunction(this, id, lambdaCode, {
        entry: fn.entry,
        handler: fn.handler,
        description: `CredentialTrack ${stage}: ${fn.description}`,
        memorySize: fn.memorySize,
        timeout: fn.timeout,
        environment: { ...common, ...access.environment, ...fn.environment },
        logGroup: fn.logGroup,
        vpc,
        vpcSubnets: { subnets: vpc.isolatedSubnets },
        securityGroups: [lambdaSg],
        reservedConcurrentExecutions: fn.concurrency,
        retryAttempts: 0,
        maxEventAge: Duration.seconds(60),
      });
      for (const s of [access.statement, ...(fn.statements ?? [])]) created.addToRolePolicy(s);
      created.node.addDependency(...rules);
      return created;
    };
    const edge = {
      INTEGRATIONS_AWS_REGION: this.region,
      INTEGRATIONS_EDGE_DRIVER: "dynamodb",
      INTEGRATIONS_EDGE_TABLE: table.tableName,
    };

    const webhook = inVpc("Webhook", databaseAccess("ingest"), {
      entry: "integration-webhook.ts",
      handler: "handler",
      description: "receives signed webhooks",
      memorySize: 512,
      timeout: Duration.seconds(29), // API Gateway waits 30 seconds at most
      concurrency: CONCURRENCY.webhook,
      environment: { ...edge, INTEGRATIONS_KMS_KEY_ARN: key.keyArn },
      logGroup: logGroup("WebhookLogs", "webhook-ingest"),
      statements: [
        new iam.PolicyStatement({
          sid: "DecryptSigningSecrets",
          actions: ["kms:Decrypt"],
          resources: [key.keyArn],
          conditions: SIGNING_SECRET_CONTEXT,
        }),
        new iam.PolicyStatement({
          sid: "EdgeTable",
          actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"],
          resources: [table.tableArn],
        }),
      ],
    });
    const api = inVpc("Api", databaseAccess("api"), {
      entry: "integration-api.ts",
      handler: "handler",
      description: "external API",
      memorySize: 512,
      timeout: Duration.seconds(29),
      concurrency: CONCURRENCY.api,
      environment: edge,
      logGroup: logGroup("ApiLogs", "external-api"),
      statements: [
        new iam.PolicyStatement({
          sid: "RateCounters",
          actions: ["dynamodb:UpdateItem"],
          resources: [table.tableArn],
          conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["RL#*"] } },
        }),
      ],
    });
    const processorAccess = databaseAccess("processor");
    const processorLogs = logGroup("ProcessorLogs", "event-processor");
    const processor = inVpc("Processor", processorAccess, {
      entry: "integration-processor.ts",
      handler: "handler",
      description: "processes webhook events",
      memorySize: 512,
      timeout: Duration.minutes(3), // works for 90 seconds at most, then finishes the last event
      concurrency: CONCURRENCY.processor,
      logGroup: processorLogs,
    });
    const cleanup = inVpc("Cleanup", processorAccess, {
      entry: "integration-processor.ts",
      handler: "cleanupHandler",
      description: "removes old event data and expired keys",
      memorySize: 256,
      timeout: Duration.minutes(5),
      concurrency: CONCURRENCY.cleanup,
      logGroup: processorLogs,
    });

    // ------------------------------------------------ Cognito: scopes and the n8n client
    const userPool = cognito.UserPool.fromUserPoolId(this, "UserPool", settings.userPoolId);
    const resourceServer = new cognito.UserPoolResourceServer(this, "ResourceServer", {
      userPool,
      identifier: RESOURCE_SERVER,
      userPoolResourceServerName: "CredentialTrack external API",
      scopes: Object.entries({ ...API_SCOPES, ...AUTOMATION_SCOPES }).map(
        ([scopeName, scopeDescription]) =>
          new cognito.ResourceServerScope({ scopeName, scopeDescription }),
      ),
    });
    // The app clients that the web app creates for integrations use these scopes: in the retained
    // stages, deleting the stack must not take them away (docs/integration-runbook.md, Section 9).
    resourceServer.applyRemovalPolicy(removalPolicy);
    // Stage 15.4: the ONE platform automation client (n8n). Client credentials only, the two
    // automation scopes only, same token lifetime as integration clients. Its secret is read once
    // at deployment time into n8n's own secret (Stage 15.12); it is never an output.
    const automationClient = new cognito.UserPoolClient(this, "AutomationClient", {
      userPool,
      userPoolClientName: `credentialtrack-${stage}-automation`,
      generateSecret: true,
      authFlows: {},
      oAuth: {
        flows: { clientCredentials: true },
        scopes: Object.keys(AUTOMATION_SCOPES).map((scope) =>
          cognito.OAuthScope.resourceServer(
            resourceServer,
            new cognito.ResourceServerScope({ scopeName: scope, scopeDescription: scope }),
          ),
        ),
      },
      accessTokenValidity: Duration.minutes(ACCESS_TOKEN_MINUTES),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
      supportedIdentityProviders: [],
    });

    const automation = inVpc("Automation", databaseAccess("automation"), {
      entry: "automation-api.ts",
      handler: "handler",
      description: "Automation API (n8n)",
      memorySize: 512,
      timeout: Duration.seconds(30), // design 6; far below the role's 60 s limits
      concurrency: CONCURRENCY.automation,
      environment: {
        ...edge,
        AUTOMATION_COGNITO_CLIENT_ID: automationClient.userPoolClientId,
        INTEGRATIONS_KMS_KEY_ARN: key.keyArn,
      },
      logGroup: logGroup("AutomationLogs", "automation-api"),
      statements: [
        new iam.PolicyStatement({
          sid: "RateCounters",
          actions: ["dynamodb:UpdateItem"],
          resources: [table.tableArn],
          conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["RL#*"] } },
        }),
        new iam.PolicyStatement({
          sid: "DecryptOutgoingSecrets",
          actions: ["kms:Decrypt"],
          resources: [key.keyArn],
          conditions: OUTGOING_SECRET_CONTEXT,
        }),
      ],
    });

    const authorizer = appFunction(this, "Authorizer", lambdaCode, {
      entry: "integration-authorizer.ts",
      handler: "handler",
      description: `CredentialTrack ${stage}: checks access tokens of the external API`,
      memorySize: 256,
      timeout: Duration.seconds(10),
      environment: {
        ...common,
        INTEGRATIONS_AWS_REGION: this.region,
        INTEGRATIONS_COGNITO_USER_POOL_ID: settings.userPoolId,
        INTEGRATIONS_COGNITO_RESOURCE_SERVER: RESOURCE_SERVER,
        AUTOMATION_COGNITO_CLIENT_ID: automationClient.userPoolClientId,
      },
      logGroup: logGroup("AuthorizerLogs", "integration-authorizer"),
      retryAttempts: 0,
    });

    // ------------------------------------------------------------ schedules
    const every = (id: string, what: string, rate: Duration, fn: typeof processor) =>
      new events.Rule(this, id, {
        description: `CredentialTrack ${stage}: ${what}`,
        schedule: events.Schedule.rate(rate),
        // The next run goes on where this one stopped.
        targets: [
          new targets.LambdaFunction(fn, { retryAttempts: 0, maxEventAge: Duration.seconds(60) }),
        ],
      });
    every("ProcessorSchedule", "process webhook events", Duration.minutes(1), processor);
    every("CleanupSchedule", "remove old event data", Duration.hours(1), cleanup);

    // ---------------------------------------------------------- API Gateway
    const httpApi = new apigw.HttpApi(this, "HttpApi", {
      apiName: `credentialtrack-${stage}-integrations`,
      description: "CredentialTrack webhooks and external API",
      createDefaultStage: false,
    });
    const tokenCheck = new HttpLambdaAuthorizer("TokenCheck", authorizer, {
      responseTypes: [HttpLambdaResponseType.SIMPLE],
      // Both belong together: AWS allows our 401 answer only WITHOUT identity sources, and then
      // nothing is cached (decided in Stage 13.7).
      identitySource: [],
      resultsCacheTtl: Duration.seconds(0),
    });
    const addRoute = (
      routeKey: string,
      integration: HttpLambdaIntegration,
      routeAuthorizer?: apigw.IHttpRouteAuthorizer,
    ) => {
      const [method, path] = routeKey.split(" ");
      return httpApi.addRoutes({
        path,
        methods: [method as apigw.HttpMethod],
        integration,
        authorizer: routeAuthorizer,
      });
    };
    const apiIntegration = new HttpLambdaIntegration("ApiIntegration", api);
    for (const key of API_ROUTE_KEYS) addRoute(key, apiIntegration, tokenCheck);
    addRoute(WEBHOOK_ROUTE_KEY, new HttpLambdaIntegration("WebhookIntegration", webhook));
    const automationIntegration = new HttpLambdaIntegration("AutomationIntegration", automation);
    const automationRoutes = AUTOMATION_ROUTE_KEYS.flatMap((key) =>
      addRoute(key, automationIntegration, tokenCheck),
    );

    const defaultStage = new apigw.HttpStage(this, "DefaultStage", {
      httpApi,
      stageName: "$default",
      autoDeploy: true,
      // For each route. A second limit per integration is in our code (DynamoDB).
      throttle: { rateLimit: 20, burstLimit: 40 },
      accessLogSettings: {
        destination: new apigw.LogGroupLogDestination(
          logGroup("AccessLogs", "integrations-access"),
        ),
        // Route names only: no path values, query strings, headers or tokens.
        format: AccessLogFormat.custom(
          JSON.stringify({
            requestId: "$context.requestId",
            time: "$context.requestTime",
            sourceIp: "$context.identity.sourceIp",
            routeKey: "$context.routeKey",
            status: "$context.status",
            responseLength: "$context.responseLength",
            latencyMs: "$context.responseLatency",
            integrationStatus: "$context.integrationStatus",
            authorizerError: "$context.authorizer.error",
            error: "$context.error.responseType",
          }),
        ),
      },
    });
    // Stage 15.4: a tighter outer limit on the automation routes (before any Lambda runs). The
    // second limit, per route and minute, is in the Automation Lambda (DynamoDB).
    // The stage names these routes, so they must exist first.
    defaultStage.node.addDependency(...automationRoutes);
    (defaultStage.node.defaultChild as apigw.CfnStage).routeSettings = Object.fromEntries(
      AUTOMATION_ROUTE_KEYS.map((routeKey) => [
        routeKey,
        // A JSON property: CloudFormation names, CDK does not convert them.
        {
          ThrottlingRateLimit: AUTOMATION_THROTTLE.rateLimit,
          ThrottlingBurstLimit: AUTOMATION_THROTTLE.burstLimit,
        },
      ]),
    );

    // ------------------------------------------------------------ web container
    // The pages under Settings > Integrations: create signing secrets (never read them back), and
    // manage the app clients of this user pool. Inbound and outgoing (Stage 15.4) secrets are
    // sealed under different contexts: one statement each, because the conditions inside one
    // statement must ALL match. Still GenerateDataKey only, on this key only.
    new iam.CfnPolicy(this, "WebTaskPolicy", {
      policyName: `credentialtrack-${stage}-integrations`,
      roles: [settings.webTaskRoleName],
      policyDocument: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            sid: "SealSigningSecrets",
            actions: ["kms:GenerateDataKey"],
            resources: [key.keyArn],
            conditions: SIGNING_SECRET_CONTEXT,
          }),
          new iam.PolicyStatement({
            sid: "SealOutgoingSigningSecrets",
            actions: ["kms:GenerateDataKey"],
            resources: [key.keyArn],
            conditions: OUTGOING_SECRET_CONTEXT,
          }),
          new iam.PolicyStatement({
            sid: "ManageApiClients",
            actions: [
              "cognito-idp:AddUserPoolClientSecret",
              "cognito-idp:CreateUserPoolClient",
              "cognito-idp:DeleteUserPoolClient",
              "cognito-idp:DeleteUserPoolClientSecret",
              "cognito-idp:ListUserPoolClientSecrets",
              "cognito-idp:UpdateUserPoolClient",
            ],
            resources: [userPool.userPoolArn],
          }),
        ],
      }),
    });

    // -------------------------------------------------------------- outputs
    new CfnOutput(this, "ApiUrl", {
      value: httpApi.apiEndpoint,
      description: "Base address of the webhooks and the external API",
    });
    new CfnOutput(this, "KmsKeyArn", {
      value: key.keyArn,
      description: "INTEGRATIONS_KMS_KEY_ARN of the web container",
    });
  }
}
