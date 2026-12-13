import { Duration, RemovalPolicy } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import type * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";
import type { FileStorage } from "./file-storage";
import { appFunction, type LambdaCodeMode } from "./lambda-code";

export interface ExportWorkerProps {
  stage: string;
  isProd: boolean;
  vpc: ec2.IVpc;
  dbSecurityGroup: ec2.ISecurityGroup;
  /**
   * The web app and migration containers. The Secrets Manager endpoint has private DNS on, so
   * EVERYTHING in the VPC reaches Secrets Manager through it - including ECS when it fetches a
   * task's secrets at start. Without this group on the endpoint, tasks cannot start.
   */
  appSecurityGroup: ec2.ISecurityGroup;
  /** postgres://credentialtrack_app@host:port/db?sslmode=verify-full&sslrootcert=... (no password) */
  databaseUrl: string;
  /** Secret with the application role's password (plain string). */
  databasePassword: secretsmanager.ISecret;
  storage: FileStorage;
  lambdaCode: LambdaCodeMode;
}

/**
 * Background report exports in AWS (Stage 12.10; docs/stage-12.10-design.md §7-§9).
 *
 *   EventBridge every minute -> worker Lambda   (claims and builds due exports)
 *   EventBridge every hour   -> clean-up Lambda (expires exports, deletes their files)
 *
 * Both run in the ISOLATED subnets (no internet, no NAT gateway): PostgreSQL directly, S3 through
 * a gateway endpoint (free) that only allows this bucket, Secrets Manager through ONE interface
 * endpoint that only the worker and the app containers' security groups may reach (private DNS
 * sends every Secrets Manager call in the VPC there, including ECS fetching task secrets). The database password is read at cold
 * start (DB_SECRET_ARN) - it is never in the function configuration.
 */
export class ExportWorker extends Construct {
  readonly worker: lambda.Function;
  readonly cleanup: lambda.Function;
  readonly securityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: ExportWorkerProps) {
    super(scope, id);
    const { stage, vpc, storage } = props;
    const isolated: ec2.SubnetSelection = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

    // ------------------------------------------------------------- network
    this.securityGroup = new ec2.SecurityGroup(this, "SecurityGroup", {
      vpc,
      allowAllOutbound: false,
      description: "Export worker Lambdas: PostgreSQL, and HTTPS to the VPC endpoints only",
    });
    this.securityGroup.addEgressRule(props.dbSecurityGroup, ec2.Port.tcp(5432), "PostgreSQL");
    // The isolated subnets have no route to the internet: HTTPS can only reach the S3 gateway
    // endpoint and the Secrets Manager interface endpoint.
    this.securityGroup.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      "VPC endpoints (S3, Secrets Manager)",
    );
    props.dbSecurityGroup.addIngressRule(
      this.securityGroup,
      ec2.Port.tcp(5432),
      "From the export worker",
    );

    const s3Endpoint = vpc.addGatewayEndpoint("S3Endpoint", {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [isolated],
    });
    // Only the files bucket is reachable through it (no copying data to other buckets).
    s3Endpoint.addToPolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()],
        actions: [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:GetObjectTagging",
          "s3:PutObjectTagging",
        ],
        resources: [storage.bucket.arnForObjects("*")],
      }),
    );

    const endpointSg = new ec2.SecurityGroup(this, "SecretsEndpointSecurityGroup", {
      vpc,
      allowAllOutbound: false,
      // (Description unchanged on purpose: changing it would replace the security group.)
      description: "Secrets Manager endpoint: HTTPS from the export worker only",
    });
    endpointSg.addIngressRule(this.securityGroup, ec2.Port.tcp(443), "From the export worker");
    // ECS fetches the web and migration tasks' secrets through this endpoint (private DNS).
    endpointSg.addIngressRule(
      props.appSecurityGroup,
      ec2.Port.tcp(443),
      "From the app and migration containers (ECS task secrets)",
    );
    vpc.addInterfaceEndpoint("SecretsManagerEndpoint", {
      service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      // ONE Availability Zone (cost); Lambdas in the other zone reach it across zones.
      subnets: { subnets: [vpc.isolatedSubnets[0]] },
      securityGroups: [endpointSg],
      privateDnsEnabled: true,
      open: false,
    });

    // ------------------------------------------------------------ functions
    const environment = {
      NODE_ENV: "production",
      NODE_OPTIONS: "--enable-source-maps",
      DATABASE_URL: props.databaseUrl,
      DATABASE_POOL_MAX: "1",
      DB_SECRET_ARN: props.databasePassword.secretArn,
      FILE_STORAGE_S3_BUCKET: storage.bucket.bucketName,
      LOG_FORMAT: "json",
    };
    const logGroup = (name: string) =>
      new logs.LogGroup(this, `${name}Logs`, {
        logGroupName: `/credentialtrack/${stage}/${name.toLowerCase()}`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: props.isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      });
    const vpcPlacement = { vpc, vpcSubnets: isolated, securityGroups: [this.securityGroup] };

    this.worker = appFunction(this, "Worker", props.lambdaCode, {
      entry: "report-export-worker.ts",
      handler: "handler",
      description: `CredentialTrack ${stage}: builds queued report exports`,
      // PDF and ZIP building; the worker starts no job with less than 90 s left, 5 jobs a run.
      memorySize: 1024,
      timeout: Duration.minutes(5),
      environment,
      logGroup: logGroup("ExportWorker"),
      ...vpcPlacement,
      // The next scheduled run retries; the database retries failed jobs itself.
      retryAttempts: 0,
      maxEventAge: Duration.seconds(60),
    });
    this.cleanup = appFunction(this, "Cleanup", props.lambdaCode, {
      entry: "report-export-worker.ts",
      handler: "cleanupHandler",
      description: `CredentialTrack ${stage}: expires report exports and deletes their files`,
      memorySize: 512,
      timeout: Duration.minutes(5),
      environment,
      logGroup: logGroup("ExportCleanup"),
      ...vpcPlacement,
      retryAttempts: 0,
      maxEventAge: Duration.minutes(10),
    });

    // ---------------------------------------------------------------- IAM
    // Exactly what each function does - no s3:*, no ListBucket, no other secret.
    this.worker.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "ExportFiles",
        actions: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
        resources: [storage.objects("exports/")],
      }),
    );
    this.worker.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "CertificatePdfsForEvidencePacks",
        actions: ["s3:GetObject", "s3:GetObjectTagging", "s3:PutObject", "s3:PutObjectTagging"],
        resources: [storage.objects("files/")],
      }),
    );
    this.cleanup.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "DeleteExpiredExportFiles",
        actions: ["s3:DeleteObject"],
        resources: [storage.objects("exports/")],
      }),
    );
    for (const fn of [this.worker, this.cleanup]) {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: "DatabasePassword",
          actions: ["secretsmanager:GetSecretValue"],
          resources: [props.databasePassword.secretArn],
        }),
      );
    }

    // ------------------------------------------------------------ schedules
    new events.Rule(this, "WorkerSchedule", {
      description: `CredentialTrack ${stage}: run the export worker every minute`,
      schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [
        new targets.LambdaFunction(this.worker, {
          retryAttempts: 0,
          maxEventAge: Duration.seconds(60),
        }),
      ],
    });
    new events.Rule(this, "CleanupSchedule", {
      description: `CredentialTrack ${stage}: export clean-up every hour`,
      schedule: events.Schedule.rate(Duration.hours(1)),
      targets: [
        new targets.LambdaFunction(this.cleanup, {
          retryAttempts: 2,
          maxEventAge: Duration.minutes(10),
        }),
      ],
    });
  }
}
