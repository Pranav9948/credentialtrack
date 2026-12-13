import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as rds from "aws-cdk-lib/aws-rds";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import type { AuthStack } from "./auth-stack";
import { ExportWorker } from "./export-worker";
import { FileProcessor } from "./file-processor";
import { FileStorage } from "./file-storage";
import type { LambdaCodeMode } from "./lambda-code";

export interface AppStackProps extends StackProps {
  stage: string;
  auth: AuthStack;
  /** Image tag to run, e.g. "v1": uses app-v1 and migrate-v1 from the ECR repository. */
  imageTag?: string;
  /** Number of web containers. Forced to 0 until an imageTag is given. */
  desiredCount: number;
  /** PEM of the CloudFront signing PUBLIC key for file links (Stage 12.10, -c filesPublicKeyFile). */
  filesPublicKeyPem: string;
  /** "bundle" (default) or "stub" (infrastructure tests). */
  lambdaCode?: LambdaCodeMode;
}

const DB_NAME = "credentialtrack";
const DB_MASTER_USER = "ctadmin";
const RDS_CA = "/certs/rds-global-bundle.pem";
/**
 * Lambda (Node.js 20+): the runtime's CA file, which includes the Amazon RDS certificates.
 * MUST be confirmed on the first deployment (docs/DEPLOYMENT.md, Stage 12.10 checks).
 */
const LAMBDA_RDS_CA = "/var/runtime/ca-cert.pem";

/**
 * CredentialTrack application hosting (Stage 7.7). See docs/DEPLOYMENT.md.
 *
 *   Browser --HTTPS--> CloudFront --HTTP + secret header--> Load balancer --> Fargate (Next.js)
 *                                                                                  |
 *                                                     RDS PostgreSQL 17 (private, TLS verified)
 *
 * - No NAT gateway (cost): containers run in public subnets with a public IP; the security
 *   group only accepts traffic from the load balancer. The database is in isolated subnets with
 *   no internet route, reachable only from the app security group.
 * - The load balancer forwards only requests carrying CloudFront's secret header; anything
 *   else (someone calling the load balancer directly) gets 403.
 * - The app connects as credentialtrack_app (no superuser, no BYPASSRLS) with
 *   sslmode=verify-full against the Amazon RDS CA bundle baked into the image.
 * - Passwords live in Secrets Manager and are injected into the containers, never in code.
 */
export class AppStack extends Stack {
  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const { stage, auth } = props;
    const isProd = stage === "prod";
    const imageTag = props.imageTag ?? "none";
    const desiredCount = props.imageTag ? props.desiredCount : 0;
    const removalPolicy = isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    // ------------------------------------------------------------------- Network
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "database", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const albSg = new ec2.SecurityGroup(this, "AlbSg", {
      vpc,
      allowAllOutbound: false,
      description: "Load balancer: HTTP from CloudFront (checked by secret header)",
    });
    const appSg = new ec2.SecurityGroup(this, "AppSg", {
      vpc,
      allowAllOutbound: true, // ECR, Secrets Manager, Cognito, CloudWatch Logs, database
      description: "App and migration containers",
    });
    const dbSg = new ec2.SecurityGroup(this, "DbSg", {
      vpc,
      allowAllOutbound: false,
      description: "Database: PostgreSQL from the app containers only",
    });
    albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "HTTP (CloudFront)");
    albSg.addEgressRule(appSg, ec2.Port.tcp(3000), "To the app");
    appSg.addIngressRule(albSg, ec2.Port.tcp(3000), "From the load balancer");
    dbSg.addIngressRule(appSg, ec2.Port.tcp(5432), "From the app containers");

    // ------------------------------------------------------------------- Secrets
    const passwordSecret = (logicalId: string, name: string, description: string) =>
      new secretsmanager.Secret(this, logicalId, {
        secretName: `credentialtrack/${stage}/${name}`,
        description,
        generateSecretString: { passwordLength: 32, excludePunctuation: true },
        removalPolicy,
      });
    const ownerPassword = passwordSecret(
      "DbOwnerPassword",
      "db-owner",
      "Password of credentialtrack_owner (migrations only)",
    );
    const appPassword = passwordSecret(
      "DbAppPassword",
      "db-app",
      "Password of credentialtrack_app (the running app; RLS-restricted)",
    );

    // ------------------------------------------------------------------ Database
    const database = new rds.DatabaseInstance(this, "Database", {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSg],
      credentials: rds.Credentials.fromGeneratedSecret(DB_MASTER_USER, {
        secretName: `credentialtrack/${stage}/db-master`,
      }),
      allocatedStorage: 20,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: false,
      publiclyAccessible: false,
      parameters: { "rds.force_ssl": "1" }, // TLS required for every connection
      backupRetention: Duration.days(isProd ? 7 : 1),
      deleteAutomatedBackups: !isProd,
      deletionProtection: isProd,
      removalPolicy: isProd ? RemovalPolicy.SNAPSHOT : RemovalPolicy.DESTROY,
    });

    // ------------------------------------------------------- Images and logs
    const repository = new ecr.Repository(this, "Repository", {
      repositoryName: `credentialtrack-${stage}`,
      imageScanOnPush: true,
      lifecycleRules: [{ maxImageCount: 10, description: "Keep the last 10 images" }],
      removalPolicy,
      emptyOnDelete: !isProd,
    });
    const logGroup = new logs.LogGroup(this, "Logs", {
      logGroupName: `/credentialtrack/${stage}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy,
    });

    const cluster = new ecs.Cluster(this, "Cluster", {
      vpc,
      clusterName: `credentialtrack-${stage}`,
    });

    // ------------------------------------------------- Load balancer and CDN
    // Shared secret between CloudFront and the load balancer: the stack's unique id.
    const originVerify = Fn.select(2, Fn.split("/", this.stackId));

    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      vpc,
      internetFacing: true,
      securityGroup: albSg,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });
    const listener = alb.addListener("Http", {
      port: 80,
      open: false,
      defaultAction: elbv2.ListenerAction.fixedResponse(403, {
        contentType: "text/plain",
        messageBody: "Forbidden",
      }),
    });

    const cdn = new cloudfront.Distribution(this, "Cdn", {
      comment: `CredentialTrack ${stage}`,
      defaultBehavior: {
        origin: new origins.HttpOrigin(alb.loadBalancerDnsName, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          customHeaders: { "X-Origin-Verify": originVerify },
          readTimeout: Duration.seconds(30),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        // Every page is per-user (cookies): never cache. Forward everything, including the
        // Host header, so Next.js sees the public address (Server Actions origin check).
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
    });
    const appUrl = `https://${cdn.distributionDomainName}`;

    // ------------------------------------------- File storage (Stage 9.8 / 12.10)
    const storage = new FileStorage(this, "FileStorage", {
      stage,
      isProd,
      appUrl,
      publicKeyPem: props.filesPublicKeyPem,
    });

    // --------------------------------------------------------------- Web app
    const webTask = new ecs.FargateTaskDefinition(this, "WebTask", {
      family: `credentialtrack-${stage}-web`,
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    webTask.addContainer("web", {
      image: ecs.ContainerImage.fromEcrRepository(repository, `app-${imageTag}`),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "web", logGroup }),
      portMappings: [{ containerPort: 3000 }],
      environment: {
        NODE_ENV: "production",
        NEXT_PUBLIC_APP_NAME: "CredentialTrack",
        NEXT_PUBLIC_APP_URL: appUrl,
        // No password in the URL: node-postgres reads it from PGPASSWORD (a secret below).
        DATABASE_URL: `postgres://credentialtrack_app@${database.dbInstanceEndpointAddress}:${database.dbInstanceEndpointPort}/${DB_NAME}?sslmode=verify-full&sslrootcert=${RDS_CA}`,
        DATABASE_POOL_MAX: "5",
        COGNITO_ISSUER_URL: auth.issuerUrl,
        COGNITO_DOMAIN_URL: auth.domainUrl,
        COGNITO_CLIENT_ID: auth.clientId,
        // File storage (server-only; src/server/storage/config.ts).
        FILE_STORAGE_DRIVER: "s3",
        FILE_STORAGE_S3_BUCKET: storage.bucket.bucketName,
        FILE_STORAGE_S3_REGION: this.region,
        FILE_STORAGE_CLOUDFRONT_URL: storage.filesUrl,
        FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID: storage.publicKey.publicKeyId,
      },
      secrets: {
        PGPASSWORD: ecs.Secret.fromSecretsManager(appPassword),
        COGNITO_CLIENT_SECRET: ecs.Secret.fromSecretsManager(auth.authSecret, "clientSecret"),
        SESSION_SECRET: ecs.Secret.fromSecretsManager(auth.authSecret, "sessionSecret"),
        FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY: ecs.Secret.fromSecretsManager(storage.signingKey),
      },
    });

    // The web app's S3 access (task role): exactly the areas it uses - no s3:*, no ListBucket.
    webTask.addToTaskRolePolicy(
      new iam.PolicyStatement({
        sid: "UploadForms",
        actions: ["s3:PutObject"],
        resources: [storage.objects("incoming/")],
      }),
    );
    webTask.addToTaskRolePolicy(
      new iam.PolicyStatement({
        sid: "ReadAndDeleteFiles",
        actions: ["s3:GetObject", "s3:GetObjectTagging", "s3:DeleteObject"],
        resources: [
          storage.objects("incoming/"),
          storage.objects("verifying/"),
          storage.objects("files/"),
          storage.objects("exports/"),
        ],
      }),
    );
    webTask.addToTaskRolePolicy(
      new iam.PolicyStatement({
        sid: "WriteFiles",
        actions: ["s3:PutObject", "s3:PutObjectTagging"],
        resources: [
          storage.objects("verifying/"),
          storage.objects("files/"),
          storage.objects("exports/"),
        ],
      }),
    );

    const service = new ecs.FargateService(this, "WebService", {
      cluster,
      serviceName: `credentialtrack-${stage}-web`,
      taskDefinition: webTask,
      desiredCount,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroups: [appSg],
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      healthCheckGracePeriod: Duration.seconds(90),
    });

    const targetGroup = new elbv2.ApplicationTargetGroup(this, "WebTargets", {
      vpc,
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      targets: [service],
      deregistrationDelay: Duration.seconds(30),
      healthCheck: { path: "/api/health", healthyHttpCodes: "200", interval: Duration.seconds(30) },
    });
    listener.addAction("FromCloudFront", {
      priority: 10,
      conditions: [elbv2.ListenerCondition.httpHeader("X-Origin-Verify", [originVerify])],
      action: elbv2.ListenerAction.forward([targetGroup]),
    });

    // ------------------------------------------------- One-off migration task
    const migrateTask = new ecs.FargateTaskDefinition(this, "MigrateTask", {
      family: `credentialtrack-${stage}-migrate`,
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    migrateTask.addContainer("migrate", {
      image: ecs.ContainerImage.fromEcrRepository(repository, `migrate-${imageTag}`),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "migrate", logGroup }),
      environment: {
        DB_HOST: database.dbInstanceEndpointAddress,
        DB_PORT: database.dbInstanceEndpointPort,
        DB_NAME,
        DB_MASTER_USER,
        DB_SSLMODE: "verify-full",
        DB_SSL_ROOT_CERT: RDS_CA,
      },
      secrets: {
        DB_MASTER_PASSWORD: ecs.Secret.fromSecretsManager(database.secret!, "password"),
        CT_OWNER_DB_PASSWORD: ecs.Secret.fromSecretsManager(ownerPassword),
        CT_APP_DB_PASSWORD: ecs.Secret.fromSecretsManager(appPassword),
      },
    });

    // ------------------------------------------ Background work (Stage 12.10)
    const lambdaCode = props.lambdaCode ?? "bundle";
    new ExportWorker(this, "ExportWorker", {
      stage,
      isProd,
      vpc,
      dbSecurityGroup: dbSg,
      appSecurityGroup: appSg,
      databaseUrl: `postgres://credentialtrack_app@${database.dbInstanceEndpointAddress}:${database.dbInstanceEndpointPort}/${DB_NAME}?sslmode=verify-full&sslrootcert=${LAMBDA_RDS_CA}`,
      databasePassword: appPassword,
      storage,
      lambdaCode,
    });
    new FileProcessor(this, "FileProcessor", { stage, isProd, storage, lambdaCode });

    // ------------------------------------------------------------------ Outputs
    const publicSubnets = vpc.selectSubnets({ subnetType: ec2.SubnetType.PUBLIC }).subnetIds;
    new CfnOutput(this, "AppUrl", { value: appUrl, description: "Open this in the browser" });
    new CfnOutput(this, "EcrRepositoryUri", { value: repository.repositoryUri });
    new CfnOutput(this, "ClusterName", { value: cluster.clusterName });
    new CfnOutput(this, "LogGroupName", { value: logGroup.logGroupName });
    new CfnOutput(this, "DatabaseEndpoint", { value: database.dbInstanceEndpointAddress });
    new CfnOutput(this, "FilesBucketName", { value: storage.bucket.bucketName });
    new CfnOutput(this, "FilesUrl", {
      value: storage.filesUrl,
      description: "CloudFront address of file links (signed URLs only)",
    });
    new CfnOutput(this, "FilesKeyPairId", { value: storage.publicKey.publicKeyId });
    new CfnOutput(this, "FilesSigningKeySecret", {
      value: storage.signingKey.secretName,
      description: "Put the CloudFront signing PRIVATE key (PEM) in this secret before first use",
    });
    new CfnOutput(this, "MigrateCommand", {
      description: "Runs the one-off database setup and migrations",
      value: Fn.join("", [
        `aws ecs run-task --profile credentialtrack --region ${this.region} --cluster `,
        cluster.clusterName,
        ` --launch-type FARGATE --task-definition ${migrateTask.family} `,
        `--network-configuration "awsvpcConfiguration={subnets=[`,
        Fn.join(",", publicSubnets),
        `],securityGroups=[`,
        appSg.securityGroupId,
        `],assignPublicIp=ENABLED}" --query "tasks[0].taskArn" --output text`,
      ]),
    });
  }
}
