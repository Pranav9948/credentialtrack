import { Annotations, Aws, Duration, RemovalPolicy } from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

/**
 * CloudFront Function (viewer response): sets Cross-Origin-Resource-Policy on every file
 * response - "cross-origin" only when the response is an MP4 video (Content-Type video/mp4, which
 * the signed link fixes via response-content-type), "same-origin" for everything else.
 */
export const CORP_FUNCTION_CODE = `function handler(event) {
  var response = event.response;
  var type = response.headers["content-type"];
  var video = !!type && type.value.split(";")[0].trim().toLowerCase() === "video/mp4";
  response.headers["cross-origin-resource-policy"] = {
    value: video ? "cross-origin" : "same-origin",
  };
  return response;
}`;

export interface FileStorageProps {
  stage: string;
  isProd: boolean;
  /** https://<app CloudFront domain>: the only origin allowed to POST upload forms (CORS). */
  appUrl: string;
  /** PEM of the CloudFront signing PUBLIC key (the private key is never in code). */
  publicKeyPem: string;
}

/**
 * Stage 9.8 storage foundation, built in Stage 12.10 (docs/stage-12.10-design.md §5-§6).
 *
 *   S3 bucket (private)                       CloudFront "files" distribution
 *     incoming/   browser upload forms          signed URLs ONLY (trusted key group)
 *     verifying/  processing snapshots          reads files/* and exports/* through OAC
 *     files/      materials, certificate PDFs   forwards only the two S3 response overrides
 *     exports/    report exports                never cached; app-equivalent security headers
 *
 * Nothing in the bucket is public: Block Public Access (all four), bucket-owner-enforced
 * ownership (no ACLs), TLS required, SSE-S3 encryption, versioning. The lifecycle rules are a
 * SAFETY NET; the database-driven clean-up remains the primary (audited) deletion.
 */
export class FileStorage extends Construct {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;
  readonly publicKey: cloudfront.PublicKey;
  /** The signing PRIVATE key: created with a random placeholder, set manually before use. */
  readonly signingKey: secretsmanager.Secret;
  readonly filesUrl: string;

  constructor(scope: Construct, id: string, props: FileStorageProps) {
    super(scope, id);
    const { stage, isProd } = props;

    this.bucket = new s3.Bucket(this, "Bucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      versioned: true,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !isProd,
      // Browser upload forms (presigned POST, materials) go straight to S3 from the app's pages.
      cors: [
        {
          allowedMethods: [s3.HttpMethods.POST],
          allowedOrigins: [props.appUrl],
          allowedHeaders: ["*"],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [
        {
          id: "exports-expire",
          prefix: "exports/",
          // 7 days retention (database) + 2 days grace; old versions 1 day later.
          expiration: Duration.days(9),
          noncurrentVersionExpiration: Duration.days(1),
        },
        {
          id: "incoming-abandoned",
          prefix: "incoming/",
          expiration: Duration.days(1),
          noncurrentVersionExpiration: Duration.days(1),
        },
        {
          id: "verifying-snapshots",
          prefix: "verifying/",
          expiration: Duration.days(2),
          noncurrentVersionExpiration: Duration.days(1),
        },
        {
          id: "files-old-versions",
          prefix: "files/",
          // Current materials and certificate PDFs NEVER expire; replaced/deleted versions are
          // kept 30 days for recovery.
          noncurrentVersionExpiration: Duration.days(30),
        },
        {
          id: "housekeeping",
          expiredObjectDeleteMarker: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    // ------------------------------------------------------------ signed URLs
    this.publicKey = new cloudfront.PublicKey(this, "SigningPublicKey", {
      encodedKey: props.publicKeyPem,
      comment: `CredentialTrack ${stage} file links`,
    });
    const keyGroup = new cloudfront.KeyGroup(this, "SigningKeyGroup", {
      items: [this.publicKey],
      comment: `CredentialTrack ${stage} file links`,
    });
    this.signingKey = new secretsmanager.Secret(this, "SigningPrivateKey", {
      secretName: `credentialtrack/${stage}/files-signing-key`,
      description:
        "CloudFront signing PRIVATE key (PEM) for file links. Created with a random placeholder: put the real key in before first use (docs/DEPLOYMENT.md).",
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    // -------------------------------------------------------- files distribution
    // The S3 download link carries response-content-disposition / response-content-type: they
    // must reach S3 (OAC signs the request, so S3 honours them). Nothing else is forwarded.
    const originRequestPolicy = new cloudfront.OriginRequestPolicy(this, "OriginRequest", {
      comment: "CredentialTrack files: only the S3 response overrides",
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.allowList(
        "response-content-disposition",
        "response-content-type",
      ),
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.none(),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
    });
    // The same headers the local file route sends (src/server/storage/file-storage.ts).
    const responseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(this, "ResponseHeaders", {
      comment: "CredentialTrack files: never sniffed, sandboxed, not cached, no referrer",
      securityHeadersBehavior: {
        contentTypeOptions: { override: true },
        contentSecurityPolicy: {
          contentSecurityPolicy: "default-src 'none'; sandbox",
          override: true,
        },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER,
          override: true,
        },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(365),
          includeSubdomains: true,
          override: true,
        },
      },
      customHeadersBehavior: {
        customHeaders: [{ header: "Cache-Control", value: "private, no-store", override: true }],
      },
    });
    // Cross-Origin-Resource-Policy is set by this function instead of the policy above: "same-origin"
    // for every file (no other site may embed it), EXCEPT MP4 videos, which the app's own pages
    // play in a <video> element from this (different) domain and so need "cross-origin". The
    // signed URL is still required for every request, and everything else stays the same.
    const corpFunction = new cloudfront.Function(this, "CorpHeader", {
      comment: "CredentialTrack files: CORP same-origin, cross-origin only for MP4 video",
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(CORP_FUNCTION_CODE),
    });

    // The origin gets a READ-ONLY reference to the bucket, so the CDK helper cannot grant
    // CloudFront the whole bucket (it would use bucket/*). The exact grant is added below:
    // files/* and exports/* only - never incoming/ or verifying/.
    const originBucket = s3.Bucket.fromBucketAttributes(this, "OriginBucket", {
      bucketName: this.bucket.bucketName,
      bucketRegionalDomainName: this.bucket.bucketRegionalDomainName,
    });
    this.distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: `CredentialTrack ${stage} files (signed URLs only)`,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(originBucket, {
          originAccessLevels: [cloudfront.AccessLevel.READ],
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        trustedKeyGroups: [keyGroup],
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy,
        responseHeadersPolicy,
        functionAssociations: [
          { function: corpFunction, eventType: cloudfront.FunctionEventType.VIEWER_RESPONSE },
        ],
        compress: false,
      },
    });
    Annotations.of(this).acknowledgeWarning(
      "@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac",
      "Intentional: the bucket policy statement below grants CloudFront files/* and exports/* only",
    );
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "CloudFrontReadsServedAreasOnly",
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal("cloudfront.amazonaws.com")],
        actions: ["s3:GetObject"],
        resources: [this.bucket.arnForObjects("files/*"), this.bucket.arnForObjects("exports/*")],
        conditions: {
          StringEquals: {
            "AWS:SourceArn": `arn:${Aws.PARTITION}:cloudfront::${Aws.ACCOUNT_ID}:distribution/${this.distribution.distributionId}`,
          },
        },
      }),
    );
    this.filesUrl = `https://${this.distribution.distributionDomainName}`;
  }

  /** "arn:...:bucket/<prefix>*" for IAM statements. */
  objects(prefix: "incoming/" | "verifying/" | "files/" | "exports/"): string {
    return this.bucket.arnForObjects(`${prefix}*`);
  }
}
