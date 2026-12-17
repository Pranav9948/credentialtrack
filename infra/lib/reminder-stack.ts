import { Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";
import { appFunction, type LambdaCodeMode } from "./lambda-code";

/**
 * Settings of the reminder stack (Stage 15), given as `-c name=value`. The stack does not reference
 * the other stacks. A wrong or missing value stops the synth with its name; values are not printed.
 */
const SETTINGS = {
  vpcId: /^vpc-[0-9a-f]{8,17}$/,
  /** The two isolated (database) subnets, separated by a comma. */
  subnetIds: /^subnet-[0-9a-f]{8,17},subnet-[0-9a-f]{8,17}$/,
  databaseHost: /^[a-z0-9][a-z0-9.-]{1,200}\.rds\.amazonaws\.com$/,
  databaseSgId: /^sg-[0-9a-f]{8,17}$/,
  /** Security group of the existing Secrets Manager endpoint. */
  secretsEndpointSgId: /^sg-[0-9a-f]{8,17}$/,
  /** The existing secret with the application role's password (full ARN). */
  appDbPasswordArn:
    /^arn:aws:secretsmanager:ap-southeast-2:\d{12}:secret:credentialtrack\/[A-Za-z0-9/_-]+-[A-Za-z0-9]{6}$/,
} as const;
export type ReminderSettings = Record<keyof typeof SETTINGS, string>;

export function reminderSettings(read: (name: string) => unknown): ReminderSettings {
  const names = Object.keys(SETTINGS) as (keyof typeof SETTINGS)[];
  const entries = names.map((name) => {
    const value = read(name);
    return [name, typeof value === "string" ? value.trim() : ""] as const;
  });
  const bad = entries.filter(([name, value]) => !SETTINGS[name].test(value)).map(([name]) => name);
  if (bad.length > 0) {
    throw new Error(
      `Missing or badly formed: ${bad.join(", ")}. Pass each one as -c name=value ` +
        "(infra/lib/reminder-stack.ts).",
    );
  }
  return Object.fromEntries(entries) as ReminderSettings;
}

export interface ReminderStackProps extends StackProps {
  stage: string;
  settings: ReminderSettings;
  lambdaCode: LambdaCodeMode;
}

/**
 * EventBridge -> reminder Lambda (every 6 hours) -> PostgreSQL. Code only until a deployment is
 * approved. A failed or missed run is made up for by the next one, so AWS does not repeat it.
 *
 * The Lambda runs in the isolated subnets (no internet) and may read exactly one secret. It needs
 * no reserved concurrency: two runs at the same time create nothing twice.
 */
export class ReminderStack extends Stack {
  constructor(scope: Construct, id: string, props: ReminderStackProps) {
    super(scope, id, props);
    const { stage, settings, lambdaCode } = props;
    const subnetIds = settings.subnetIds.split(",");

    const vpc = ec2.Vpc.fromVpcAttributes(this, "Vpc", {
      vpcId: settings.vpcId,
      availabilityZones: subnetIds.map((_, i) => `zone-${i + 1}`), // not used anywhere
      isolatedSubnetIds: subnetIds,
    });
    const lambdaSg = new ec2.SecurityGroup(this, "LambdaSg", {
      vpc,
      allowAllOutbound: false,
      description: "Reminder Lambda: PostgreSQL and the Secrets Manager endpoint only",
    });
    const reach = (name: string, groupId: string, port: number) => {
      const group = ec2.SecurityGroup.fromSecurityGroupId(this, `${name}Sg`, groupId, {
        mutable: false,
      });
      lambdaSg.addEgressRule(group, ec2.Port.tcp(port), name);
      return new ec2.CfnSecurityGroupIngress(this, `${name}FromLambda`, {
        groupId,
        ipProtocol: "tcp",
        fromPort: port,
        toPort: port,
        sourceSecurityGroupId: lambdaSg.securityGroupId,
        description: "From the reminder Lambda",
      });
    };
    const rules = [
      reach("Database", settings.databaseSgId, 5432),
      reach("Secrets", settings.secretsEndpointSgId, 443),
    ];

    const reminders = appFunction(this, "Reminders", lambdaCode, {
      entry: "reminders.ts",
      handler: "handler",
      description: `CredentialTrack ${stage}: creates in-app reminders`,
      memorySize: 256,
      timeout: Duration.minutes(3), // works for 90 seconds at most, then finishes the last call
      environment: {
        NODE_ENV: "production",
        NODE_OPTIONS: "--enable-source-maps",
        LOG_FORMAT: "json",
        DATABASE_URL:
          `postgres://credentialtrack_app@${settings.databaseHost}:5432/` +
          "credentialtrack?sslmode=verify-full&sslrootcert=/var/runtime/ca-cert.pem",
        DB_SECRET_ARN: settings.appDbPasswordArn,
      },
      logGroup: new logs.LogGroup(this, "Logs", {
        logGroupName: `/credentialtrack/${stage}/reminders`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: stage === "prod" ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      }),
      vpc,
      vpcSubnets: { subnets: vpc.isolatedSubnets },
      securityGroups: [lambdaSg],
      retryAttempts: 0,
      maxEventAge: Duration.seconds(60),
    });
    reminders.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "DatabasePassword",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [settings.appDbPasswordArn],
      }),
    );
    reminders.node.addDependency(...rules);

    new events.Rule(this, "Schedule", {
      description: `CredentialTrack ${stage}: create in-app reminders`,
      schedule: events.Schedule.rate(Duration.hours(6)),
      targets: [
        new targets.LambdaFunction(reminders, {
          retryAttempts: 0,
          maxEventAge: Duration.minutes(5),
        }),
      ],
    });
  }
}
