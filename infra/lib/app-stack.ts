import {
  Annotations,
  CfnOutput,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  Token,
  type StackProps,
} from "aws-cdk-lib";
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
import {
  databasePasswordSecretName,
  RETAINED_STAGES,
  type DatabasePasswordRole,
} from "./integration-stack";
import { resolveOriginMigration, type OriginMigration } from "./origin-migration";

/**
 * Image tags the ECR lifecycle policy must never expire: the known-good v8 images to roll back to
 * while Stage 13 is pushed and deployed, and the Stage 13 images themselves (app-s13 and
 * migrate-s13, built from 0f59cbc). Exact tags, no wildcards. Remove the v8 tags only after
 * Stage 13 is accepted.
 */
export const ROLLBACK_IMAGE_TAGS: readonly string[] = [
  "app-v8",
  "migrate-v8",
  "app-s13",
  "migrate-s13",
];
/** A tag names at most one image at a time, so a rule keeping 100 never expires its image. */
export const ROLLBACK_KEEP_COUNT = 100;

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
  /**
   * Private load balancer migration step (./origin-migration.ts, -c originStep and
   * -c vpcOriginSgId). Default: step 1.
   */
  originMigration?: OriginMigration;
  /**
   * Image tag of the migration task only (-c migrateImageTag), e.g. "v9" while the web service
   * still runs "v8": the new migrations run BEFORE the new web image starts. Default: imageTag.
   */
  migrateImageTag?: string;
  /**
   * Stage 13: the integrations stack (bin/integrations.ts) is deployed. Without it, this template
   * is unchanged. With it: the web container gets the INTEGRATIONS_* settings, and the migration
   * task gets the four database passwords that stack created (scripts/db/bootstrap.mts gives the
   * roles their logins).
   */
  integrations?: AppIntegrations;
}

export interface AppIntegrations {
  /** The integrations stack's KmsKeyArn output (-c integrationsKmsKeyArn): a key ARN, no alias. */
  kmsKeyArn: string;
}

/** Same rule as src/server/integrations/config.ts: a key ARN (not an alias) and its region. */
const KMS_KEY_ARN = /^arn:aws:kms:([a-z0-9-]+):([0-9]{12}):key\/[A-Za-z0-9-]{1,128}$/;
/** An ECR tag as used here (app-<tag>, migrate-<tag>). */
const IMAGE_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
/** Migration task variable -> the integrations stack's password (fixed names, retained in dev/prod). */
const MIGRATION_PASSWORDS: [string, DatabasePasswordRole][] = [
  ["CT_INTEGRATION_INGEST_DB_PASSWORD", "ingest"],
  ["CT_INTEGRATION_API_DB_PASSWORD", "api"],
  ["CT_INTEGRATION_PROCESSOR_DB_PASSWORD", "processor"],
  ["CT_AUTOMATION_DB_PASSWORD", "automation"],
];

/** -c migrateImageTag: undefined (= imageTag) or a tag; only together with -c imageTag. */
export function resolveMigrateImageTag(imageTag?: string, migrateImageTag?: unknown): string {
  if (migrateImageTag === undefined) return imageTag ?? "none";
  if (typeof migrateImageTag !== "string" || !IMAGE_TAG.test(migrateImageTag)) {
    throw new Error(
      `migrateImageTag must be an image tag like v9 (got: ${JSON.stringify(migrateImageTag)})`,
    );
  }
  if (!imageTag) throw new Error("migrateImageTag needs -c imageTag as well");
  return migrateImageTag;
}

/** Checks -c integrationsKmsKeyArn against the stack's region (and account, when known). */
export function checkIntegrationsKmsKeyArn(arn: unknown, region: string, account?: string): string {
  const match = typeof arn === "string" ? KMS_KEY_ARN.exec(arn) : null;
  if (!match) {
    throw new Error("integrationsKmsKeyArn must be a KMS key ARN (not an alias)");
  }
  if (match[1] !== region) throw new Error(`integrationsKmsKeyArn must be in ${region}`);
  if (account !== undefined && match[2] !== account) {
    throw new Error("integrationsKmsKeyArn must be in this stack's AWS account");
  }
  return arn as string;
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
 *   Browser --HTTPS--> CloudFront --VPC origin (AWS private network): HTTP + secret header-->
 *       INTERNAL load balancer (isolated subnets) --> Fargate (Next.js)
 *                                                       |
 *                                    RDS PostgreSQL 17 (private, TLS verified)
 *
 * - No NAT gateway (cost): containers run in public subnets with a public IP; the security
 *   group only accepts traffic from the load balancers. The database is in isolated subnets with
 *   no internet route, reachable only from the app security group.
 * - H1 (P2 security), ./origin-migration.ts: CloudFront reaches the INTERNAL load balancer through
 *   a CloudFront VPC origin, so application traffic never crosses the public internet and the
 *   load balancer has no public address. Its security group admits only the CloudFront VPC origin
 *   service security group. Until step 3, the old internet-facing load balancer stays for
 *   rollback (step 1: CloudFront still uses it; step 2: unused).
 * - Every load balancer forwards only requests carrying CloudFront's secret header; anything
 *   else gets 403.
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
    const migrateImageTag = resolveMigrateImageTag(props.imageTag, props.migrateImageTag);
    const integrations = props.integrations && {
      kmsKeyArn: checkIntegrationsKmsKeyArn(
        props.integrations.kmsKeyArn,
        this.region,
        Token.isUnresolved(this.account) ? undefined : this.account,
      ),
    };
    const desiredCount = props.imageTag ? props.desiredCount : 0;
    const removalPolicy = isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    // Validated again here, so a stack built directly (tests) obeys the same rules as bin/.
    const migration = resolveOriginMigration({
      originStep: props.originMigration?.step,
      vpcOriginSgId: props.originMigration?.vpcOriginSgId,
    });
    /** Steps 1 and 2 keep the internet-facing load balancer (rollback); step 3 removes it. */
    const keepPublicAlb = migration.step < 3;
    /** Steps 2 and 3: CloudFront uses the VPC origin. */
    const useVpcOrigin = migration.step >= 2;
    /** Steps 1-3: the internal load balancer and the VPC origin exist (step 0: not started). */
    const hasPrivateAlb = migration.step >= 1;

    // ------------------------------------------------------------------- Network
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "database", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    // The old internet-facing load balancer's group (unchanged; removed in step 3).
    const albSg = keepPublicAlb
      ? new ec2.SecurityGroup(this, "AlbSg", {
          vpc,
          allowAllOutbound: false,
          description: "Load balancer: HTTP from CloudFront (checked by secret header)",
        })
      : undefined;
    // The internal load balancer's group: NO public ingress. From step 2 it admits only the
    // CloudFront VPC origin service security group (added further down, with the CloudFront
    // switch depending on it).
    const privateAlbSg = hasPrivateAlb
      ? new ec2.SecurityGroup(this, "PrivateAlbSg", {
          vpc,
          allowAllOutbound: false,
          description: "Internal load balancer: HTTP from the CloudFront VPC origin only",
        })
      : undefined;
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
    if (albSg) {
      albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "HTTP (CloudFront)");
      albSg.addEgressRule(appSg, ec2.Port.tcp(3000), "To the app");
      appSg.addIngressRule(albSg, ec2.Port.tcp(3000), "From the load balancer");
    }
    if (privateAlbSg) {
      privateAlbSg.addEgressRule(appSg, ec2.Port.tcp(3000), "To the app");
      appSg.addIngressRule(privateAlbSg, ec2.Port.tcp(3000), "From the internal load balancer");
    }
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
    // dev and prod (RETAINED_STAGES; dev holds the production data): deletion protection, a final
    // snapshot when the stack deletes the instance, and the automated backups kept after the
    // instance is gone. Other stages are throwaway.
    // Backup retention stays as before (prod 7 days, others 1 day): CloudFormation rates a
    // BackupRetentionPeriod change as a conditional replacement, so it is a separate, later step.
    const protectDatabase = RETAINED_STAGES.includes(stage);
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
      deleteAutomatedBackups: !protectDatabase,
      deletionProtection: protectDatabase,
      removalPolicy: protectDatabase ? RemovalPolicy.SNAPSHOT : RemovalPolicy.DESTROY,
    });

    // ------------------------------------------------------- Images and logs
    const repository = new ecr.Repository(this, "Repository", {
      repositoryName: `credentialtrack-${stage}`,
      imageScanOnPush: true,
      // The first rules claim the rollback images: an image matched by a higher-priority rule is
      // never expired by a lower-priority one, and each keeps up to ROLLBACK_KEEP_COUNT. One rule
      // per tag, because ECR selects only images carrying EVERY tag of a tagPatternList. The last
      // rule is the old "Keep the last 10 images" for everything else.
      lifecycleRules: [
        ...ROLLBACK_IMAGE_TAGS.map((tag, i) => ({
          rulePriority: i + 1,
          description: `Keep the rollback image ${tag}`,
          tagStatus: ecr.TagStatus.TAGGED,
          tagPatternList: [tag],
          maxImageCount: ROLLBACK_KEEP_COUNT,
        })),
        {
          rulePriority: ROLLBACK_IMAGE_TAGS.length + 1,
          maxImageCount: 10,
          description: "Keep the last 10 images",
        },
      ],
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

    const forbidden = () =>
      elbv2.ListenerAction.fixedResponse(403, {
        contentType: "text/plain",
        messageBody: "Forbidden",
      });

    // The old internet-facing load balancer: construct ids unchanged (steps 1 and 2), removed in
    // step 3. Renaming or changing it would REPLACE it - never do that during the migration.
    const publicAlb = albSg
      ? (() => {
          const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
            vpc,
            internetFacing: true,
            securityGroup: albSg,
            vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
          });
          const listener = alb.addListener("Http", {
            port: 80,
            open: false,
            defaultAction: forbidden(),
          });
          return { alb, listener };
        })()
      : undefined;

    // The internal load balancer (H1): isolated subnets, no public address, reachable only through
    // the CloudFront VPC origin. Same listener design: 403 unless the secret header matches.
    const privateAlb = privateAlbSg
      ? new elbv2.ApplicationLoadBalancer(this, "PrivateAlb", {
          vpc,
          internetFacing: false,
          securityGroup: privateAlbSg,
          vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        })
      : undefined;
    const privateListener = privateAlb?.addListener("PrivateHttp", {
      port: 80,
      open: false, // no automatic 0.0.0.0/0 rule
      defaultAction: forbidden(),
    });

    // The CloudFront VPC origin for the internal load balancer. Created in step 1 (unused) so that
    // AWS creates the CloudFront-VPCOrigins-Service-SG security group, whose id step 2 needs.
    // Protocol and port are set explicitly: CloudFront talks plain HTTP on 80 over the AWS private
    // network (never "match viewer", which would try HTTPS on a listener that does not exist).
    const vpcOrigin = privateAlb
      ? new cloudfront.VpcOrigin(this, "AppVpcOrigin", {
          endpoint: cloudfront.VpcOriginEndpoint.applicationLoadBalancer(privateAlb),
          vpcOriginName: `credentialtrack-${stage}-web`,
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          httpPort: 80,
          httpsPort: 443,
        })
      : undefined;

    // Step 2+: the ONLY ingress of the internal load balancer - HTTP from the CloudFront VPC origin
    // service security group (looked up read-only after step 1; -c vpcOriginSgId). A separate
    // resource so CloudFront can depend on it: the rule exists before CloudFront switches.
    const vpcOriginIngress =
      migration.vpcOriginSgId && privateAlbSg
        ? new ec2.CfnSecurityGroupIngress(this, "PrivateAlbFromVpcOrigin", {
            groupId: privateAlbSg.securityGroupId,
            ipProtocol: "tcp",
            fromPort: 80,
            toPort: 80,
            sourceSecurityGroupId: migration.vpcOriginSgId,
            description: "HTTP from the CloudFront VPC origin service security group",
          })
        : undefined;

    const originOptions = {
      customHeaders: { "X-Origin-Verify": originVerify },
      readTimeout: Duration.seconds(30),
    };
    let origin: cloudfront.IOrigin;
    if (useVpcOrigin && vpcOrigin) {
      origin = origins.VpcOrigin.withVpcOrigin(vpcOrigin, originOptions);
    } else if (publicAlb) {
      origin = new origins.HttpOrigin(publicAlb.alb.loadBalancerDnsName, {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
        ...originOptions,
      });
    } else {
      throw new Error("No origin for CloudFront"); // unreachable: steps 0-2 keep the public ALB
    }

    const cdn = new cloudfront.Distribution(this, "Cdn", {
      comment: `CredentialTrack ${stage}`,
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        // Every page is per-user (cookies): never cache. Forward everything, including the
        // Host header, so Next.js sees the public address (Server Actions origin check).
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
    });
    if (vpcOriginIngress) cdn.node.addDependency(vpcOriginIngress);
    if (migration.step === 0) {
      Annotations.of(this).addInfo(
        "Origin migration step 0: not started (no internal load balancer, no VPC origin).",
      );
    }
    if (migration.step === 1) {
      Annotations.of(this).addInfo(
        "Origin migration step 1: CloudFront still uses the internet-facing load balancer.",
      );
    }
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
        // Stage 13 (src/server/integrations/config.ts). The user pool id is the last part of the
        // issuer URL that already comes from the Auth stack: no new cross-stack export. The
        // resource server keeps its default (credentialtrack-api). The web role's KMS and Cognito
        // rights come from the integrations stack (WebTaskPolicy).
        ...(integrations && {
          INTEGRATIONS_DRIVER: "aws",
          INTEGRATIONS_AWS_REGION: this.region,
          INTEGRATIONS_KMS_KEY_ARN: integrations.kmsKeyArn,
          INTEGRATIONS_COGNITO_USER_POOL_ID: Fn.select(3, Fn.split("/", auth.issuerUrl)),
        }),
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

    // One target group per load balancer, both with the same settings and health check. In steps 1
    // and 2 the service registers with BOTH (ECS keeps every task in both; a new task must be
    // healthy in both before an old one stops). Step 3: the internal one only.
    const webTargets = (targetGroupId: string) =>
      new elbv2.ApplicationTargetGroup(this, targetGroupId, {
        vpc,
        port: 3000,
        protocol: elbv2.ApplicationProtocol.HTTP,
        targetType: elbv2.TargetType.IP,
        targets: [service],
        deregistrationDelay: Duration.seconds(30),
        healthCheck: {
          path: "/api/health",
          healthyHttpCodes: "200",
          interval: Duration.seconds(30),
        },
      });
    const fromCloudFront = (listener: elbv2.ApplicationListener, targets: elbv2.ITargetGroup) =>
      listener.addAction("FromCloudFront", {
        priority: 10,
        conditions: [elbv2.ListenerCondition.httpHeader("X-Origin-Verify", [originVerify])],
        action: elbv2.ListenerAction.forward([targets as elbv2.IApplicationTargetGroup]),
      });
    if (publicAlb) fromCloudFront(publicAlb.listener, webTargets("WebTargets"));
    if (privateListener) fromCloudFront(privateListener, webTargets("PrivateWebTargets"));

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
      image: ecs.ContainerImage.fromEcrRepository(repository, `migrate-${migrateImageTag}`),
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
        // Stage 13/15: the integrations stack's passwords, by their fixed names. ECS reads them
        // when the task starts; a missing secret stops the task before it connects anywhere.
        ...(integrations &&
          Object.fromEntries(
            MIGRATION_PASSWORDS.map(([variable, role]) => [
              variable,
              ecs.Secret.fromSecretsManager(
                secretsmanager.Secret.fromSecretNameV2(
                  this,
                  `MigrationPassword-${role}`,
                  databasePasswordSecretName(stage, role),
                ),
              ),
            ]),
          )),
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
    // For the read-only lookup of CloudFront-VPCOrigins-Service-SG after step 1 (DEPLOYMENT.md).
    // Step 0 has none of these three (as before the migration code), so it matches what is live.
    if (vpcOrigin) {
      new CfnOutput(this, "VpcId", { value: vpc.vpcId });
      new CfnOutput(this, "VpcOriginId", {
        value: vpcOrigin.vpcOriginId,
        description: "CloudFront VPC origin of the internal load balancer",
      });
      new CfnOutput(this, "OriginMigrationStep", { value: String(migration.step) });
    }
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
