/**
 * Infrastructure definition tests (Stage 12.10). Pure synthesis: no AWS calls, no credentials.
 * Run: `npm test` in infra/ (node --test with tsx). Lambdas use placeholder code ("stub").
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import {
  AppStack,
  checkIntegrationsKmsKeyArn,
  resolveMigrateImageTag,
  ROLLBACK_IMAGE_TAGS,
  ROLLBACK_KEEP_COUNT,
  type AppStackProps,
} from "../lib/app-stack";
import { AuthStack } from "../lib/auth-stack";
import { DATABASE_PASSWORD_ROLES, databasePasswordSecretName } from "../lib/integration-stack";
import { CORP_FUNCTION_CODE } from "../lib/file-storage";
import { parseFilesPublicKeyPem } from "../lib/files-public-key";
import {
  parseOriginStep,
  parseVpcOriginSgId,
  resolveOriginMigration,
  type OriginMigration,
} from "../lib/origin-migration";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Statement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Principal?: unknown;
  Condition?: unknown;
}

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBLIC_PEM = keys.publicKey.export({ type: "spki", format: "pem" }).toString().trim();
const PRIVATE_PEM = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();

function synth(stage: string, originMigration?: OriginMigration): Template {
  const cdkJson = JSON.parse(readFileSync(path.join(__dirname, "..", "cdk.json"), "utf8"));
  const app = new App({ context: { ...cdkJson.context, stage } });
  const env = { region: "ap-southeast-2" };
  const auth = new AuthStack(app, `CredentialTrack-Auth-${stage}`, {
    env,
    stage,
    appUrl: "http://localhost:3000",
  });
  const stack = new AppStack(app, `CredentialTrack-App-${stage}`, {
    env,
    stage,
    auth,
    desiredCount: 1,
    filesPublicKeyPem: PUBLIC_PEM,
    lambdaCode: "stub",
    originMigration,
  });
  return Template.fromStack(stack);
}

const dev = synth("dev");
const prod = synth("prod");
const resources = (t: Template): Json => t.toJSON().Resources as Json;
const ofType = (t: Template, type: string) =>
  Object.entries(resources(t)).filter(([, r]) => (r as Json).Type === type) as [string, Json][];
const one = (t: Template, type: string, idPrefix: string): Json => {
  const found = ofType(t, type).filter(([id]) => id.startsWith(idPrefix));
  assert.equal(found.length, 1, `exactly one ${type} ${idPrefix}*`);
  return found[0][1];
};
const asList = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);
const policyOf = (t: Template, idPrefix: string): Statement[] =>
  one(t, "AWS::IAM::Policy", idPrefix).Properties.PolicyDocument.Statement;
/** "bucketArn/<suffix>" for a Fn::Join of the files bucket ARN, or null. */
function bucketSuffix(resource: unknown): string | null {
  const join = (resource as Json)?.["Fn::Join"];
  if (!join) return null;
  const [first, second] = join[1];
  if (
    first?.["Fn::GetAtt"]?.[0]?.startsWith("FileStorageBucket") &&
    first["Fn::GetAtt"][1] === "Arn"
  ) {
    return second as string;
  }
  return null;
}
function s3Grants(statements: Statement[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const s of statements) {
    if (!asList(s.Action).some((a) => a.startsWith("s3:"))) continue;
    out[s.Sid ?? "?"] = asList(s.Resource).map((r) => bucketSuffix(r) ?? JSON.stringify(r));
  }
  return out;
}
const sorted = (a: string | string[]) => [...asList(a)].sort();

/**
 * "AppSg" from { "Fn::GetAtt": ["AppSg1234ABCD", "GroupId"] } (logical id without CDK's hash);
 * a literal group id (e.g. the CloudFront VPC origin service group from -c vpcOriginSgId) as is.
 */
function sgName(ref: unknown): string | undefined {
  if (typeof ref === "string" && ref.startsWith("sg-")) return ref;
  const id = (ref as Json)?.["Fn::GetAtt"]?.[0] as string | undefined;
  return id?.replace(/[0-9A-F]{8}$/, "");
}

/** Every security-group rule (inline and separate), as "Group in|out proto ports peer", sorted. */
function securityGroupRules(t: Template): string[] {
  const port = (r: Json) =>
    r.IpProtocol === "-1"
      ? "all"
      : r.FromPort === r.ToPort
        ? `${r.FromPort}`
        : `${r.FromPort}-${r.ToPort}`;
  const peer = (r: Json) =>
    sgName(r.SourceSecurityGroupId ?? r.DestinationSecurityGroupId) ?? r.CidrIp ?? r.CidrIpv6;
  const out: string[] = [];
  for (const [id, sg] of ofType(t, "AWS::EC2::SecurityGroup")) {
    const name = id.replace(/[0-9A-F]{8}$/, "");
    for (const r of (sg.Properties.SecurityGroupIngress ?? []) as Json[])
      out.push(`${name} in ${r.IpProtocol} ${port(r)} ${peer(r)}`);
    for (const r of (sg.Properties.SecurityGroupEgress ?? []) as Json[])
      out.push(`${name} out ${r.IpProtocol} ${port(r)} ${peer(r)}`);
  }
  for (const [, r] of ofType(t, "AWS::EC2::SecurityGroupIngress")) {
    const p = r.Properties;
    out.push(`${sgName(p.GroupId)} in ${p.IpProtocol} ${port(p)} ${peer(p)}`);
  }
  for (const [, r] of ofType(t, "AWS::EC2::SecurityGroupEgress")) {
    const p = r.Properties;
    out.push(`${sgName(p.GroupId)} out ${p.IpProtocol} ${port(p)} ${peer(p)}`);
  }
  return out.sort();
}

describe("files public key", () => {
  it("accepts a PEM public key", () => {
    assert.equal(parseFilesPublicKeyPem(`\n${PUBLIC_PEM}\n`), PUBLIC_PEM);
  });
  it("rejects a private key, junk, and a public key with a private key appended", () => {
    assert.throws(() => parseFilesPublicKeyPem(PRIVATE_PEM), /PUBLIC key/);
    assert.throws(() => parseFilesPublicKeyPem("not a key"), /PUBLIC key/);
    assert.throws(() => parseFilesPublicKeyPem(`${PUBLIC_PEM}\n${PRIVATE_PEM}`), /PUBLIC key/);
    assert.throws(() => parseFilesPublicKeyPem(`${PRIVATE_PEM}\n${PUBLIC_PEM}`), /PUBLIC key/);
  });
  it("never puts private key material in the template", () => {
    const text = JSON.stringify(dev.toJSON());
    assert.ok(!text.includes("PRIVATE KEY"));
    assert.ok(text.includes(PUBLIC_PEM.split("\n")[1]), "the public key is used");
  });
});

describe("files bucket", () => {
  const bucket = one(dev, "AWS::S3::Bucket", "FileStorageBucket");
  it("is private, owner-enforced, encrypted and versioned", () => {
    assert.deepEqual(bucket.Properties.PublicAccessBlockConfiguration, {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    assert.deepEqual(bucket.Properties.OwnershipControls, {
      Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }],
    });
    assert.equal(
      bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0]
        .ServerSideEncryptionByDefault.SSEAlgorithm,
      "AES256",
    );
    assert.deepEqual(bucket.Properties.VersioningConfiguration, { Status: "Enabled" });
  });

  it("allows only browser POST uploads from the app via CORS", () => {
    const rules = bucket.Properties.CorsConfiguration.CorsRules;
    assert.equal(rules.length, 1);
    assert.deepEqual(rules[0].AllowedMethods, ["POST"]);
    assert.equal(rules[0].AllowedOrigins.length, 1);
    assert.notEqual(rules[0].AllowedOrigins[0], "*");
  });

  it("expires temporary areas and old versions automatically", () => {
    const rules = Object.fromEntries(
      (bucket.Properties.LifecycleConfiguration.Rules as Json[]).map((r) => [r.Id, r]),
    );
    assert.deepEqual(Object.keys(rules).sort(), [
      "exports-expire",
      "files-old-versions",
      "housekeeping",
      "incoming-abandoned",
      "verifying-snapshots",
    ]);
    const expect = (id: string, prefix: string, days: number | undefined, noncurrent: number) => {
      assert.equal(rules[id].Prefix, prefix);
      assert.equal(rules[id].ExpirationInDays, days);
      assert.equal(rules[id].NoncurrentVersionExpiration.NoncurrentDays, noncurrent);
      assert.equal(rules[id].Status, "Enabled");
    };
    expect("exports-expire", "exports/", 9, 1);
    expect("incoming-abandoned", "incoming/", 1, 1);
    expect("verifying-snapshots", "verifying/", 2, 1);
    expect("files-old-versions", "files/", undefined, 30);
    assert.equal(rules.housekeeping.Prefix, undefined);
    assert.equal(rules.housekeeping.ExpiredObjectDeleteMarker, true);
    assert.equal(rules.housekeeping.AbortIncompleteMultipartUpload.DaysAfterInitiation, 1);
  });

  it("is deleted with the dev stack but retained in prod", () => {
    assert.equal(bucket.DeletionPolicy, "Delete");
    assert.equal(ofType(dev, "Custom::S3AutoDeleteObjects").length, 1);
    assert.equal(one(prod, "AWS::S3::Bucket", "FileStorageBucket").DeletionPolicy, "Retain");
    assert.equal(ofType(prod, "Custom::S3AutoDeleteObjects").length, 0);
  });

  it("bucket policy: TLS only, and CloudFront reads only files/ and exports/", () => {
    for (const t of [dev, prod]) {
      const statements: Statement[] = one(t, "AWS::S3::BucketPolicy", "FileStorageBucketPolicy")
        .Properties.PolicyDocument.Statement;
      const tls = statements.filter(
        (s) => s.Effect === "Deny" && JSON.stringify(s.Condition).includes("aws:SecureTransport"),
      );
      assert.equal(tls.length, 1);
      assert.ok(JSON.stringify(statements).includes('"s3:TlsVersion":1.2'));
      const cloudFront = statements.filter((s) =>
        JSON.stringify(s.Principal ?? "").includes("cloudfront.amazonaws.com"),
      );
      assert.equal(cloudFront.length, 1);
      assert.deepEqual(asList(cloudFront[0].Action), ["s3:GetObject"]);
      assert.deepEqual(asList(cloudFront[0].Resource).map(bucketSuffix).sort(), [
        "/exports/*",
        "/files/*",
      ]);
      assert.ok(JSON.stringify(cloudFront[0].Condition).includes("AWS:SourceArn"));
      for (const s of statements.filter((x) => x.Effect === "Allow")) {
        assert.ok(!asList(s.Action).includes("s3:*"), "no s3:* grants");
      }
    }
  });
});

describe("files CloudFront distribution", () => {
  const distribution = one(dev, "AWS::CloudFront::Distribution", "FileStorageDistribution");
  const behaviour = distribution.Properties.DistributionConfig.DefaultCacheBehavior;
  it("serves only signed GET/HEAD over HTTPS without caching", () => {
    assert.equal(behaviour.ViewerProtocolPolicy, "https-only");
    assert.deepEqual(behaviour.AllowedMethods, ["GET", "HEAD"]);
    assert.equal(behaviour.TrustedKeyGroups.length, 1);
    assert.match(behaviour.TrustedKeyGroups[0].Ref, /^FileStorageSigningKeyGroup/);
    assert.equal(behaviour.CachePolicyId, "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"); // CachingDisabled
    assert.equal(distribution.Properties.DistributionConfig.Origins.length, 1);
    assert.ok(distribution.Properties.DistributionConfig.Origins[0].OriginAccessControlId);
  });
  it("forwards only the two response-override query strings", () => {
    const policy = one(dev, "AWS::CloudFront::OriginRequestPolicy", "FileStorageOriginRequest");
    const config = policy.Properties.OriginRequestPolicyConfig;
    assert.equal(config.QueryStringsConfig.QueryStringBehavior, "whitelist");
    assert.deepEqual(config.QueryStringsConfig.QueryStrings.sort(), [
      "response-content-disposition",
      "response-content-type",
    ]);
    assert.equal(config.HeadersConfig.HeaderBehavior, "none");
    assert.equal(config.CookiesConfig.CookieBehavior, "none");
    assert.match(behaviour.OriginRequestPolicyId.Ref, /^FileStorageOriginRequest/);
  });
  it("adds strict security headers", () => {
    const policy = one(dev, "AWS::CloudFront::ResponseHeadersPolicy", "FileStorageResponseHeaders");
    const config = policy.Properties.ResponseHeadersPolicyConfig;
    const sec = config.SecurityHeadersConfig;
    assert.equal(sec.ContentTypeOptions.Override, true);
    assert.match(sec.ContentSecurityPolicy.ContentSecurityPolicy, /default-src 'none'/);
    assert.match(sec.ContentSecurityPolicy.ContentSecurityPolicy, /sandbox/);
    assert.equal(sec.ReferrerPolicy.ReferrerPolicy, "no-referrer");
    assert.ok(sec.StrictTransportSecurity);
    assert.ok(JSON.stringify(config.CustomHeadersConfig).includes("private, no-store"));
    assert.match(behaviour.ResponseHeadersPolicyId.Ref, /^FileStorageResponseHeaders/);
    // CORP comes from the viewer-response function (videos may be played by the app's pages).
    assert.ok(!JSON.stringify(config.CustomHeadersConfig).includes("Cross-Origin-Resource-Policy"));
  });
  it("sets Cross-Origin-Resource-Policy per file type with a viewer-response function", () => {
    const fn = one(dev, "AWS::CloudFront::Function", "FileStorageCorpHeader");
    assert.equal(fn.Properties.FunctionConfig.Runtime, "cloudfront-js-2.0");
    const associations = behaviour.FunctionAssociations;
    assert.equal(associations.length, 1);
    assert.equal(associations[0].EventType, "viewer-response");
    // Run the function code itself on sample responses.
    const handler = new Function(`${CORP_FUNCTION_CODE}; return handler;`)();
    const corp = (headers: Record<string, { value: string }>) =>
      handler({ response: { headers } }).headers["cross-origin-resource-policy"].value;
    assert.equal(corp({ "content-type": { value: "video/mp4" } }), "cross-origin");
    assert.equal(corp({ "content-type": { value: "Video/MP4; codecs=avc1" } }), "cross-origin");
    assert.equal(corp({ "content-type": { value: "application/pdf" } }), "same-origin");
    assert.equal(corp({ "content-type": { value: "video/quicktime" } }), "same-origin");
    assert.equal(corp({}), "same-origin");
  });
  it("trusts exactly the given public key", () => {
    const key = one(dev, "AWS::CloudFront::PublicKey", "FileStorageSigningPublicKey");
    assert.equal(key.Properties.PublicKeyConfig.EncodedKey.trim(), PUBLIC_PEM);
  });
});

describe("IAM least privilege", () => {
  const newPolicies = [
    "WebTaskTaskRoleDefaultPolicy",
    "ExportWorkerServiceRoleDefaultPolicy",
    "ExportWorkerCleanupServiceRoleDefaultPolicy",
    "FileProcessorFunctionServiceRoleDefaultPolicy",
  ];
  it("no wildcard actions or whole-bucket object grants in the new policies", () => {
    for (const id of newPolicies) {
      for (const s of policyOf(dev, id)) {
        for (const a of asList(s.Action)) assert.ok(!a.includes("*"), `${id}: ${a}`);
        for (const r of asList(s.Resource)) {
          const suffix = bucketSuffix(r);
          if (suffix !== null) assert.match(suffix, /^\/[a-z]+\/\*$/, `${id}: ${suffix}`);
          assert.notEqual(r, "*", id);
        }
      }
    }
  });
  it("web app task role", () => {
    const statements = policyOf(dev, "WebTaskTaskRoleDefaultPolicy");
    const bySid = Object.fromEntries(statements.map((s) => [s.Sid, s]));
    assert.deepEqual(Object.keys(bySid).sort(), [
      "ReadAndDeleteFiles",
      "UploadForms",
      "WriteFiles",
    ]);
    assert.deepEqual(sorted(bySid.UploadForms.Action), ["s3:PutObject"]);
    assert.deepEqual(sorted(bySid.ReadAndDeleteFiles.Action), [
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:GetObjectTagging",
    ]);
    assert.deepEqual(sorted(bySid.WriteFiles.Action), ["s3:PutObject", "s3:PutObjectTagging"]);
    const grants = s3Grants(statements);
    assert.deepEqual(grants.UploadForms, ["/incoming/*"]);
    assert.deepEqual(grants.WriteFiles.sort(), ["/exports/*", "/files/*", "/verifying/*"]);
    assert.ok(
      grants.ReadAndDeleteFiles.every((g) => /^\/(incoming|verifying|files|exports)\/\*$/.test(g)),
    );
  });
  it("export worker", () => {
    const statements = policyOf(dev, "ExportWorkerServiceRoleDefaultPolicy");
    const bySid = Object.fromEntries(statements.map((s) => [s.Sid, s]));
    assert.deepEqual(Object.keys(bySid).sort(), [
      "CertificatePdfsForEvidencePacks",
      "DatabasePassword",
      "ExportFiles",
    ]);
    assert.deepEqual(sorted(bySid.ExportFiles.Action), [
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:PutObject",
    ]);
    assert.deepEqual(s3Grants(statements).ExportFiles, ["/exports/*"]);
    assert.deepEqual(sorted(bySid.CertificatePdfsForEvidencePacks.Action), [
      "s3:GetObject",
      "s3:GetObjectTagging",
      "s3:PutObject",
      "s3:PutObjectTagging",
    ]);
    assert.deepEqual(s3Grants(statements).CertificatePdfsForEvidencePacks, ["/files/*"]);
    assert.deepEqual(asList(bySid.DatabasePassword.Action), ["secretsmanager:GetSecretValue"]);
    assert.match((bySid.DatabasePassword.Resource as Json).Ref, /^DbAppPassword/);
  });
  it("export cleanup", () => {
    const statements = policyOf(dev, "ExportWorkerCleanupServiceRoleDefaultPolicy");
    assert.deepEqual(statements.map((s) => s.Sid).sort(), [
      "DatabasePassword",
      "DeleteExpiredExportFiles",
    ]);
    const del = statements.find((s) => s.Sid === "DeleteExpiredExportFiles")!;
    assert.deepEqual(asList(del.Action), ["s3:DeleteObject"]);
    assert.deepEqual(s3Grants(statements).DeleteExpiredExportFiles, ["/exports/*"]);
  });
  it("file processor reads and tags verification snapshots only", () => {
    const statements = policyOf(dev, "FileProcessorFunctionServiceRoleDefaultPolicy");
    assert.equal(statements.length, 1);
    assert.deepEqual(sorted(statements[0].Action), [
      "s3:GetObject",
      "s3:GetObjectTagging",
      "s3:PutObjectTagging",
    ]);
    assert.deepEqual(s3Grants(statements).VerificationSnapshotsOnly, ["/verifying/*"]);
  });
  it("only the web execution role reads the signing key secret", () => {
    const readers = ofType(dev, "AWS::IAM::Policy").filter(([, p]) =>
      JSON.stringify(p.Properties.PolicyDocument).includes("FileStorageSigningPrivateKey"),
    );
    assert.deepEqual(
      readers.map(([id]) => id.replace(/[0-9A-F]{8}$/, "")),
      ["WebTaskExecutionRoleDefaultPolicy"],
    );
  });
  it("the signing key secret starts with a random placeholder, never real key material", () => {
    const secret = one(dev, "AWS::SecretsManager::Secret", "FileStorageSigningPrivateKey");
    assert.equal(secret.Properties.Name, "credentialtrack/dev/files-signing-key");
    assert.ok(secret.Properties.GenerateSecretString);
    assert.equal(secret.Properties.SecretString, undefined);
  });
});

describe("export worker and file processor Lambdas", () => {
  const fn = (prefix: string) => one(dev, "AWS::Lambda::Function", prefix).Properties;
  const worker = fn("ExportWorker3");
  const cleanup = fn("ExportWorkerCleanup");
  const processor = fn("FileProcessorFunction");

  it("runtime, memory and timeouts", () => {
    for (const f of [worker, cleanup, processor]) {
      assert.equal(f.Runtime, "nodejs22.x");
      assert.deepEqual(f.Architectures, ["arm64"]);
    }
    assert.deepEqual([worker.MemorySize, worker.Timeout], [1024, 300]);
    assert.deepEqual([cleanup.MemorySize, cleanup.Timeout], [512, 300]);
    assert.deepEqual([processor.MemorySize, processor.Timeout], [2048, 120]);
  });

  it("the export Lambdas run in the isolated subnets with their own security group", () => {
    for (const f of [worker, cleanup]) {
      const subnets = f.VpcConfig.SubnetIds.map((s: Json) => s.Ref).sort();
      assert.deepEqual(subnets.length, 2);
      assert.ok(subnets.every((s: string) => s.startsWith("VpcdatabaseSubnet")));
      assert.equal(f.VpcConfig.SecurityGroupIds.length, 1);
      assert.match(f.VpcConfig.SecurityGroupIds[0]["Fn::GetAtt"][0], /^ExportWorkerSecurityGroup/);
    }
    assert.equal(processor.VpcConfig, undefined, "the file processor needs no VPC");
  });

  it("environment holds no secret values", () => {
    for (const f of [worker, cleanup]) {
      const vars = f.Environment.Variables as Json;
      assert.deepEqual(Object.keys(vars).sort(), [
        "DATABASE_POOL_MAX",
        "DATABASE_URL",
        "DB_SECRET_ARN",
        "FILE_STORAGE_S3_BUCKET",
        "LOG_FORMAT",
        "NODE_ENV",
        "NODE_OPTIONS",
      ]);
      assert.match(vars.DB_SECRET_ARN.Ref, /^DbAppPassword/);
      const parts = vars.DATABASE_URL["Fn::Join"][1] as unknown[];
      assert.equal(parts[0], "postgres://credentialtrack_app@", "app role, no password in URL");
      assert.equal(
        parts.at(-1),
        "/credentialtrack?sslmode=verify-full&sslrootcert=/var/runtime/ca-cert.pem",
      );
    }
    for (const f of [worker, cleanup, processor]) {
      for (const [name, v] of Object.entries(f.Environment.Variables as Json)) {
        assert.ok(!/PASSWORD|PRIVATE|SECRET_KEY|AWS_ACCESS/i.test(name), name);
        if (typeof v === "string") assert.ok(!/BEGIN|password=/i.test(v), name);
      }
    }
  });

  it("security groups: database and HTTPS out only; DB and endpoint accept the worker", () => {
    const sg = one(dev, "AWS::EC2::SecurityGroup", "ExportWorkerSecurityGroup").Properties;
    assert.deepEqual(
      sg.SecurityGroupEgress.map((e: Json) => [e.IpProtocol, e.FromPort, e.ToPort]),
      [["tcp", 443, 443]],
    );
    const toDb = one(
      dev,
      "AWS::EC2::SecurityGroupEgress",
      "ExportWorkerSecurityGrouptoCredentialTrack",
    ).Properties;
    assert.deepEqual([toDb.FromPort, toDb.ToPort], [5432, 5432]);
    assert.match(toDb.DestinationSecurityGroupId["Fn::GetAtt"][0], /^DbSg/);
    const dbIn = one(
      dev,
      "AWS::EC2::SecurityGroupIngress",
      "DbSgfromCredentialTrackAppdevExportWorker",
    ).Properties;
    assert.deepEqual([dbIn.FromPort, dbIn.ToPort], [5432, 5432]);
  });

  it("Secrets Manager endpoint: HTTPS from the export worker AND the app containers, nothing else", () => {
    // Private DNS sends every Secrets Manager call in the VPC to the endpoint - including ECS
    // fetching the web and migration tasks' secrets (app security group). Without the app rule,
    // ECS tasks fail with "unable to retrieve secret from asm" (seen on the first v7 migration).
    const endpointSg = one(
      dev,
      "AWS::EC2::SecurityGroup",
      "ExportWorkerSecretsEndpointSecurityGroup",
    );
    assert.equal(endpointSg.Properties.SecurityGroupIngress, undefined, "no inline (CIDR) ingress");
    const rules = ofType(dev, "AWS::EC2::SecurityGroupIngress")
      .map(([, r]) => r.Properties)
      .filter((p) => /^ExportWorkerSecretsEndpointSecurityGroup/.test(p.GroupId["Fn::GetAtt"][0]));
    assert.deepEqual(
      rules
        .map((p) => [p.IpProtocol, p.FromPort, p.ToPort, sgName(p.SourceSecurityGroupId), p.CidrIp])
        .sort(),
      [
        ["tcp", 443, 443, "AppSg", undefined],
        ["tcp", 443, 443, "ExportWorkerSecurityGroup", undefined],
      ],
    );
  });

  it("security groups: the complete rule list (no unrelated or open rules)", () => {
    // Every rule in the stack (default = origin migration step 1). The only internet-facing one is
    // the OLD load balancer's HTTP 80 (its listener only forwards requests carrying CloudFront's
    // secret header); it disappears in step 3 (see "private load balancer migration" below).
    assert.deepEqual(securityGroupRules(dev), [
      "AlbSg in tcp 80 0.0.0.0/0",
      "AlbSg out tcp 3000 AppSg",
      "AppSg in tcp 3000 AlbSg",
      "AppSg in tcp 3000 PrivateAlbSg",
      "AppSg out -1 all 0.0.0.0/0",
      "DbSg in tcp 5432 AppSg",
      "DbSg in tcp 5432 ExportWorkerSecurityGroup",
      "DbSg out icmp 252-86 255.255.255.255/32",
      "ExportWorkerSecretsEndpointSecurityGroup in tcp 443 AppSg",
      "ExportWorkerSecretsEndpointSecurityGroup in tcp 443 ExportWorkerSecurityGroup",
      "ExportWorkerSecretsEndpointSecurityGroup out icmp 252-86 255.255.255.255/32",
      "ExportWorkerSecurityGroup out tcp 443 0.0.0.0/0",
      "ExportWorkerSecurityGroup out tcp 5432 DbSg",
      "PrivateAlbSg out tcp 3000 AppSg",
    ]);
  });

  it("VPC endpoints: S3 gateway (files bucket only) and one Secrets Manager interface", () => {
    const s3 = one(dev, "AWS::EC2::VPCEndpoint", "VpcS3Endpoint").Properties;
    assert.deepEqual(s3.RouteTableIds.map((r: Json) => r.Ref.replace(/RouteTable.*/, "")).sort(), [
      "VpcdatabaseSubnet1",
      "VpcdatabaseSubnet2",
    ]);
    for (const s of s3.PolicyDocument.Statement as Statement[]) {
      assert.equal(bucketSuffix(s.Resource), "/*");
      for (const a of asList(s.Action)) assert.ok(!a.includes("*"), a);
    }
    const sm = one(dev, "AWS::EC2::VPCEndpoint", "VpcSecretsManagerEndpoint").Properties;
    assert.equal(sm.VpcEndpointType, "Interface");
    assert.equal(sm.PrivateDnsEnabled, true);
    assert.equal(sm.SubnetIds.length, 1, "one AZ only (cost)");
    assert.equal(ofType(dev, "AWS::EC2::NatGateway").length, 0, "still no NAT gateway");
  });

  it("schedules: worker every minute without retries, cleanup hourly", () => {
    const rule = (prefix: string) => one(dev, "AWS::Events::Rule", prefix).Properties;
    const w = rule("ExportWorkerWorkerSchedule");
    assert.equal(w.ScheduleExpression, "rate(1 minute)");
    assert.equal(w.Targets[0].RetryPolicy.MaximumRetryAttempts, 0);
    const c = rule("ExportWorkerCleanupSchedule");
    assert.equal(c.ScheduleExpression, "rate(1 hour)");
    assert.equal(c.Targets[0].RetryPolicy.MaximumRetryAttempts, 2, "EventBridge retries delivery");
    const invoke = ofType(dev, "AWS::Lambda::EventInvokeConfig").map(([id, r]) => [
      id.replace(/[0-9A-F]{8}$/, ""),
      r.Properties.MaximumRetryAttempts,
    ]);
    assert.deepEqual(invoke.sort(), [
      ["ExportWorkerCleanupEventInvokeConfig", 0],
      ["ExportWorkerEventInvokeConfig", 0],
      ["FileProcessorFunctionEventInvokeConfig", 2],
    ]);
  });

  it("the file processor is triggered only by new verification snapshots", () => {
    const notifications = one(
      dev,
      "Custom::S3BucketNotifications",
      "FileStorageBucketNotifications",
    );
    const config = notifications.Properties.NotificationConfiguration;
    assert.equal(config.LambdaFunctionConfigurations.length, 1);
    const lambdaConfig = config.LambdaFunctionConfigurations[0];
    assert.equal(lambdaConfig.Events[0], "s3:ObjectCreated:*");
    assert.deepEqual(lambdaConfig.Filter.Key.FilterRules, [
      { Name: "prefix", Value: "verifying/" },
    ]);
  });

  it("log groups keep logs for one month", () => {
    for (const prefix of [
      "ExportWorkerExportWorkerLogs",
      "ExportWorkerExportCleanupLogs",
      "FileProcessorLogs",
    ]) {
      assert.equal(one(dev, "AWS::Logs::LogGroup", prefix).Properties.RetentionInDays, 30);
    }
  });
});

describe("web app wiring", () => {
  it("passes file storage settings and the signing key as a secret", () => {
    const web = one(dev, "AWS::ECS::TaskDefinition", "WebTask").Properties.ContainerDefinitions[0];
    const value = (name: string) => (web.Environment as Json[]).find((e) => e.Name === name)?.Value;
    assert.equal(value("FILE_STORAGE_DRIVER"), "s3");
    assert.equal(value("FILE_STORAGE_S3_REGION"), "ap-southeast-2");
    assert.match(value("FILE_STORAGE_S3_BUCKET").Ref, /^FileStorageBucket/);
    assert.ok(
      JSON.stringify(value("FILE_STORAGE_CLOUDFRONT_URL")).includes("FileStorageDistribution"),
    );
    assert.match(value("FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID").Ref, /^FileStorageSigningPublicKey/);
    const secret = (web.Secrets as Json[]).find(
      (e) => e.Name === "FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY",
    );
    assert.ok(secret, "the signing key comes from Secrets Manager");
    assert.ok(JSON.stringify(secret.ValueFrom).includes("FileStorageSigningPrivateKey"));
    const containers = ofType(dev, "AWS::ECS::TaskDefinition").flatMap(
      ([, r]) => r.Properties.ContainerDefinitions as Json[],
    );
    for (const c of containers) {
      for (const e of (c.Environment ?? []) as Json[]) {
        assert.ok(!/PRIVATE_KEY|PASSWORD/.test(e.Name), `${e.Name} must be a secret`);
      }
    }
  });
  it("outputs the bucket, files URL, key pair id and secret name", () => {
    const outputs = Object.keys(dev.toJSON().Outputs);
    for (const o of ["FilesBucketName", "FilesUrl", "FilesKeyPairId", "FilesSigningKeySecret"]) {
      assert.ok(outputs.includes(o), o);
    }
  });
  it("existing Stage 7.7 resources are still defined", () => {
    const ids = Object.keys(resources(dev));
    for (const prefix of [
      "Vpc8378EB38",
      "Database",
      "DbSg",
      "AppSg",
      "Alb",
      "Cdn",
      "WebTask",
      "WebService",
      "MigrateTask",
      "Repository",
      "DbAppPassword",
      "DbOwnerPassword",
    ]) {
      assert.ok(
        ids.some((id) => id.startsWith(prefix)),
        prefix,
      );
    }
  });
});

// ------------------------------------------------------------------------------------------------
// H1 (P2 security): private load balancer migration (lib/origin-migration.ts, DEPLOYMENT.md)
// ------------------------------------------------------------------------------------------------

/** A syntactically valid but made-up group id: local synthesis only, never a real AWS group. */
const TEST_VPC_ORIGIN_SG = "sg-0123456789abcdef0";

/**
 * Logical ids of the resources deployed with v8 (cdk.out of that deployment). A different id
 * means CloudFormation would create a new resource and delete the old one: never during the
 * migration (the old load balancer stays until step 3; CloudFront and ECS are only modified).
 */
const LIVE = {
  alb: "Alb16C2F182",
  albSg: "AlbSg1155C1BE",
  albListener: "AlbHttp7966E42E",
  albRule: "AlbHttpFromCloudFrontRule96A65FAB",
  albTargets: "WebTargets2F627E77",
  albToApp: "AlbSgtoCredentialTrackAppdevAppSgCE24C5EF30002012C86E",
  appFromAlb: "AppSgfromCredentialTrackAppdevAlbSgA829514A300051E34C04",
  cdn: "Cdn9963B1AD",
  service: "WebService7F8A1763",
  webTask: "WebTask51ED7374",
  migrateTask: "MigrateTaskFA2E2E9A",
  appSg: "AppSg898BCA4E",
} as const;
const OLD_ALB_IDS: string[] = [
  LIVE.alb,
  LIVE.albSg,
  LIVE.albListener,
  LIVE.albRule,
  LIVE.albTargets,
  LIVE.albToApp,
  LIVE.appFromAlb,
];

const step1 = dev; // the default
const step2 = synth("dev", { step: 2, vpcOriginSgId: TEST_VPC_ORIGIN_SG });
const step3 = synth("dev", { step: 3, vpcOriginSgId: TEST_VPC_ORIGIN_SG });
const STEPS: [string, Template][] = [
  ["step 1", step1],
  ["step 2", step2],
  ["step 3", step3],
];

/** Property paths that differ between two values ("" = the whole value). */
function changedPaths(a: unknown, b: unknown, at = ""): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (isObj(a) && isObj(b)) {
    const keys = new Set([...Object.keys(a as Json), ...Object.keys(b as Json)]);
    return [...keys].flatMap((k) =>
      changedPaths((a as Json)[k], (b as Json)[k], at ? `${at}.${k}` : k),
    );
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    return a.flatMap((v, i) => changedPaths(v, b[i], `${at}[${i}]`));
  }
  return [at];
}

/** What a deployment from template a to template b would do (Metadata ignored). */
function templateChanges(a: Template, b: Template) {
  const ra = resources(a);
  const rb = resources(b);
  const strip = (r: Json) => ({ ...r, Metadata: undefined });
  const modified: Record<string, string[]> = {};
  for (const id of Object.keys(rb)) {
    if (id in ra) {
      const paths = changedPaths(strip(ra[id]), strip(rb[id]));
      if (paths.length) modified[id] = paths;
    }
  }
  return {
    added: Object.keys(rb)
      .filter((id) => !(id in ra))
      .sort(),
    removed: Object.keys(ra)
      .filter((id) => !(id in rb))
      .sort(),
    modified,
  };
}

const res = (t: Template, id: string): Json => resources(t)[id] as Json;
/** The resource whose logical id is exactly `name` + CDK's 8-character hash (e.g. PrivateAlb). */
const theOne = (t: Template, name: string): [string, Json] => {
  const exact = new RegExp(`^${name}[0-9A-F]{8}$`);
  const found = Object.entries(resources(t)).filter(([id]) => exact.test(id)) as [string, Json][];
  assert.equal(found.length, 1, `exactly one ${name}<hash>`);
  return found[0];
};
const cdnConfig = (t: Template): Json => res(t, LIVE.cdn).Properties.DistributionConfig;
const cdnOrigin = (t: Template): Json => cdnConfig(t).Origins[0];
const serviceTargetGroups = (t: Template): string[] =>
  (res(t, LIVE.service).Properties.LoadBalancers as Json[]).map((l) => l.TargetGroupArn.Ref).sort();
const rulesOf = (t: Template, group: string) =>
  securityGroupRules(t).filter((r) => r.startsWith(`${group} `));

describe("origin migration context (-c originStep, -c vpcOriginSgId)", () => {
  it("originStep: 0, 1, 2 or 3 (string or number); default 1; anything else is refused", () => {
    assert.equal(parseOriginStep(undefined), 1);
    // Step 0 (not started) is valid since Stage 13 must be deployable without the migration.
    assert.equal(parseOriginStep("0"), 0);
    assert.equal(parseOriginStep(0), 0);
    assert.equal(parseOriginStep("1"), 1);
    assert.equal(parseOriginStep("2"), 2);
    assert.equal(parseOriginStep(3), 3);
    for (const bad of [
      "4",
      "-1",
      "00",
      "0.0",
      "1.0",
      "two",
      "",
      " ",
      "12",
      null,
      true,
      2.5,
      -0.5,
      {},
    ]) {
      assert.throws(() => parseOriginStep(bad), /originStep must be 0, 1, 2 or 3/, String(bad));
    }
  });

  it("vpcOriginSgId: absent, or sg- with 8 or 17 lowercase hex characters; nothing else", () => {
    assert.equal(parseVpcOriginSgId(undefined), undefined);
    assert.equal(parseVpcOriginSgId("sg-0123456789abcdef0"), "sg-0123456789abcdef0");
    assert.equal(parseVpcOriginSgId("sg-0123abcd"), "sg-0123abcd");
    for (const bad of [
      "",
      "sg-",
      "sg-123",
      "sg-0123456789abcdef",
      "sg-0123456789abcdef01",
      "SG-0123456789abcdef0",
      "sg-0123456789ABCDEF0",
      "sg-0123456789abcdeg0",
      " sg-0123456789abcdef0",
      "sg-0123456789abcdef0 ",
      "sg-0123456789abcdef0;sg-0123abcd",
      "pl-0123456789abcdef0",
      "CloudFront-VPCOrigins-Service-SG",
      123,
      null,
    ]) {
      assert.throws(() => parseVpcOriginSgId(bad), /vpcOriginSgId must be/, String(bad));
    }
  });

  it("steps 2 and 3 need the group id; step 1 refuses one (no rule can be applied too early)", () => {
    assert.deepEqual(resolveOriginMigration({}), { step: 1, vpcOriginSgId: undefined });
    assert.throws(() => resolveOriginMigration({ originStep: "2" }), /needs -c vpcOriginSgId/);
    assert.throws(() => resolveOriginMigration({ originStep: "3" }), /needs -c vpcOriginSgId/);
    assert.throws(
      () => resolveOriginMigration({ originStep: "1", vpcOriginSgId: TEST_VPC_ORIGIN_SG }),
      /only used from originStep=2/,
    );
    assert.deepEqual(resolveOriginMigration({ originStep: "0" }), {
      step: 0,
      vpcOriginSgId: undefined,
    });
    assert.throws(
      () => resolveOriginMigration({ originStep: "0", vpcOriginSgId: TEST_VPC_ORIGIN_SG }),
      /only used from originStep=2/,
    );
    assert.throws(
      () => resolveOriginMigration({ originStep: "2", vpcOriginSgId: "sg-bad" }),
      /vpcOriginSgId must be/,
    );
  });

  it("the stack itself refuses an invalid combination (not only bin/)", () => {
    const build = (originMigration: OriginMigration) => {
      const app = new App();
      const auth = new AuthStack(app, "A", { stage: "dev", appUrl: "http://localhost:3000" });
      new AppStack(app, "B", {
        stage: "dev",
        auth,
        desiredCount: 1,
        filesPublicKeyPem: PUBLIC_PEM,
        lambdaCode: "stub",
        originMigration,
      });
    };
    assert.throws(() => build({ step: 2 }), /needs -c vpcOriginSgId/);
    assert.throws(() => build({ step: 3, vpcOriginSgId: "sg-nope" }), /vpcOriginSgId must be/);
    assert.throws(
      () => build({ step: 1, vpcOriginSgId: TEST_VPC_ORIGIN_SG }),
      /only used from originStep=2/,
    );
    assert.throws(
      () => build({ step: 0, vpcOriginSgId: TEST_VPC_ORIGIN_SG }),
      /only used from originStep=2/,
    );
  });
});

describe("private load balancer migration (H1)", () => {
  it("every step: an INTERNAL load balancer in the isolated (database) subnets", () => {
    for (const [name, t] of STEPS) {
      const [, alb] = theOne(t, "PrivateAlb");
      assert.equal(alb.Type, "AWS::ElasticLoadBalancingV2::LoadBalancer", name);
      assert.equal(alb.Properties.Scheme, "internal", name);
      const subnets = (alb.Properties.Subnets as Json[]).map((s) => s.Ref).sort();
      assert.equal(subnets.length, 2, name);
      assert.ok(
        subnets.every((s) => /^VpcdatabaseSubnet[12]Subnet/.test(s)),
        `${name}: ${subnets}`,
      );
      assert.deepEqual(alb.Properties.SecurityGroups, [
        { "Fn::GetAtt": [theOne(t, "PrivateAlbSg")[0], "GroupId"] },
      ]);
    }
  });

  it("every step: the internal load balancer's group has no CIDR ingress at all", () => {
    assert.deepEqual(rulesOf(step1, "PrivateAlbSg"), ["PrivateAlbSg out tcp 3000 AppSg"]);
    for (const t of [step2, step3]) {
      assert.deepEqual(rulesOf(t, "PrivateAlbSg"), [
        `PrivateAlbSg in tcp 80 ${TEST_VPC_ORIGIN_SG}`,
        "PrivateAlbSg out tcp 3000 AppSg",
      ]);
    }
    for (const [name, t] of STEPS) {
      for (const rule of rulesOf(t, "PrivateAlbSg")) {
        assert.ok(!/\d+\.\d+\.\d+\.\d+\/\d+|::\//.test(rule), `${name}: ${rule}`);
      }
      assert.ok(!("SecurityGroupIngress" in theOne(t, "PrivateAlbSg")[1].Properties), name);
    }
  });

  it("every step: listener 80 answers 403 unless CloudFront's secret header matches", () => {
    for (const [name, t] of STEPS) {
      const [listenerId, listener] = theOne(t, "PrivateAlbPrivateHttp");
      assert.equal(listener.Properties.Port, 80, name);
      assert.equal(listener.Properties.Protocol, "HTTP", name);
      assert.deepEqual(listener.Properties.DefaultActions, [
        {
          Type: "fixed-response",
          FixedResponseConfig: {
            ContentType: "text/plain",
            MessageBody: "Forbidden",
            StatusCode: "403",
          },
        },
      ]);
      const rules = ofType(t, "AWS::ElasticLoadBalancingV2::ListenerRule").filter(
        ([, r]) => r.Properties.ListenerArn.Ref === listenerId,
      );
      assert.equal(rules.length, 1, name);
      const rule = rules[0][1].Properties;
      assert.equal(rule.Priority, 10);
      assert.deepEqual(rule.Conditions, [
        {
          Field: "http-header",
          HttpHeaderConfig: {
            HttpHeaderName: "X-Origin-Verify",
            Values: [{ "Fn::Select": [2, { "Fn::Split": ["/", { Ref: "AWS::StackId" }] }] }],
          },
        },
      ]);
      assert.deepEqual(rule.Actions, [
        { Type: "forward", TargetGroupArn: { Ref: theOne(t, "PrivateWebTargets")[0] } },
      ]);
    }
  });

  it("every step: the VPC origin is plain HTTP on port 80 to the internal load balancer", () => {
    for (const [name, t] of STEPS) {
      const [, origin] = theOne(t, "AppVpcOrigin");
      assert.equal(origin.Type, "AWS::CloudFront::VpcOrigin", name);
      const c = origin.Properties.VpcOriginEndpointConfig;
      assert.equal(c.OriginProtocolPolicy, "http-only", name);
      assert.equal(c.HTTPPort, 80, name);
      assert.deepEqual(c.Arn, { Ref: theOne(t, "PrivateAlb")[0] }, name);
      assert.equal(c.Name, "credentialtrack-dev-web", name);
    }
  });

  it("the private target group has the same settings and health check as the old one", () => {
    const settings = (r: Json) => {
      const p = { ...r.Properties };
      delete p.Tags;
      return p;
    };
    assert.deepEqual(
      settings(theOne(step1, "PrivateWebTargets")[1]),
      settings(res(step1, LIVE.albTargets)),
    );
    assert.equal(theOne(step3, "PrivateWebTargets")[1].Properties.HealthCheckPath, "/api/health");
  });

  it("steps 1 and 2: the web service is registered with BOTH target groups; step 3: private only", () => {
    const privateTg = theOne(step1, "PrivateWebTargets")[0];
    assert.deepEqual(serviceTargetGroups(step1), [privateTg, LIVE.albTargets].sort());
    assert.deepEqual(serviceTargetGroups(step2), [privateTg, LIVE.albTargets].sort());
    assert.deepEqual(serviceTargetGroups(step3), [privateTg]);
    for (const [name, t] of STEPS) {
      for (const lb of res(t, LIVE.service).Properties.LoadBalancers as Json[]) {
        assert.equal(lb.ContainerName, "web", name);
        assert.equal(lb.ContainerPort, 3000, name);
      }
    }
  });

  it("the web service keeps its deployment settings (only its target groups change)", () => {
    const keep = (t: Template) => {
      const p = { ...res(t, LIVE.service).Properties };
      delete p.LoadBalancers;
      return p;
    };
    assert.deepEqual(keep(step2), keep(step1));
    assert.deepEqual(keep(step3), keep(step1));
    const p = res(step1, LIVE.service).Properties;
    assert.deepEqual(p.DeploymentConfiguration, {
      DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      MaximumPercent: 200,
      MinimumHealthyPercent: 100,
    });
    assert.equal(p.HealthCheckGracePeriodSeconds, 90);
  });

  it("steps 1 and 2 keep the old load balancer with its v8 logical ids and settings", () => {
    for (const t of [step1, step2]) {
      for (const id of OLD_ALB_IDS) assert.ok(res(t, id), id);
      assert.equal(res(t, LIVE.alb).Properties.Scheme, "internet-facing");
      assert.deepEqual(res(step2, LIVE.alb), res(step1, LIVE.alb));
    }
    // Step 1: CloudFront still uses it, exactly as before.
    assert.deepEqual(cdnOrigin(step1).DomainName, { "Fn::GetAtt": [LIVE.alb, "DNSName"] });
    assert.equal(cdnOrigin(step1).CustomOriginConfig.OriginProtocolPolicy, "http-only");
    assert.equal(cdnOrigin(step1).VpcOriginConfig, undefined);
  });

  it("steps 2 and 3: CloudFront uses the VPC origin; header, origin id and behavior unchanged", () => {
    for (const t of [step2, step3]) {
      const o = cdnOrigin(t);
      assert.equal(o.CustomOriginConfig, undefined);
      assert.deepEqual(o.VpcOriginConfig, {
        OriginReadTimeout: 30,
        VpcOriginId: { "Fn::GetAtt": [theOne(t, "AppVpcOrigin")[0], "Id"] },
      });
      assert.deepEqual(o.DomainName, { "Fn::GetAtt": [theOne(t, "PrivateAlb")[0], "DNSName"] });
      assert.equal(o.Id, cdnOrigin(step1).Id, "origin id unchanged");
      assert.deepEqual(o.OriginCustomHeaders, cdnOrigin(step1).OriginCustomHeaders);
      assert.deepEqual(cdnConfig(t).DefaultCacheBehavior, cdnConfig(step1).DefaultCacheBehavior);
    }
    assert.deepEqual(cdnOrigin(step1).OriginCustomHeaders, [
      {
        HeaderName: "X-Origin-Verify",
        HeaderValue: { "Fn::Select": [2, { "Fn::Split": ["/", { Ref: "AWS::StackId" }] }] },
      },
    ]);
  });

  it("every step: ALL_VIEWER origin requests (Host header forwarded) and no caching", () => {
    for (const [name, t] of STEPS) {
      const b = cdnConfig(t).DefaultCacheBehavior;
      assert.equal(b.OriginRequestPolicyId, "216adef6-5c7f-47e4-b989-5492eafa07d3", name); // AllViewer
      assert.equal(b.CachePolicyId, "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", name); // CachingDisabled
      assert.equal(b.ViewerProtocolPolicy, "redirect-to-https", name);
      assert.equal(cdnConfig(t).Aliases, undefined, `${name}: no custom domain`);
    }
  });

  it("step 2: the VPC origin ingress rule exists BEFORE CloudFront switches (DependsOn)", () => {
    const ingress = res(step2, "PrivateAlbFromVpcOrigin");
    assert.equal(ingress.Type, "AWS::EC2::SecurityGroupIngress");
    assert.equal(ingress.Properties.SourceSecurityGroupId, TEST_VPC_ORIGIN_SG);
    assert.ok(asList(res(step2, LIVE.cdn).DependsOn ?? []).includes("PrivateAlbFromVpcOrigin"));
    assert.ok(asList(res(step3, LIVE.cdn).DependsOn ?? []).includes("PrivateAlbFromVpcOrigin"));
    assert.equal(res(step1, "PrivateAlbFromVpcOrigin"), undefined);
  });

  it("deploy 2 (step 1 -> 2) adds the ingress rule and MODIFIES CloudFront's origin only", () => {
    const c = templateChanges(step1, step2);
    assert.deepEqual(c.added, ["PrivateAlbFromVpcOrigin"]);
    assert.deepEqual(c.removed, []);
    assert.deepEqual(Object.keys(c.modified), [LIVE.cdn]);
    // Same logical id and type = an in-place update of the same distribution (same domain name).
    assert.equal(res(step2, LIVE.cdn).Type, "AWS::CloudFront::Distribution");
    assert.deepEqual(c.modified[LIVE.cdn].sort(), [
      "DependsOn",
      "Properties.DistributionConfig.Origins[0].CustomOriginConfig",
      "Properties.DistributionConfig.Origins[0].DomainName.Fn::GetAtt[0]",
      "Properties.DistributionConfig.Origins[0].VpcOriginConfig",
    ]);
  });

  it("deploy 3 (step 2 -> 3) removes exactly the old load balancer and modifies only ECS", () => {
    const c = templateChanges(step2, step3);
    assert.deepEqual(c.added, []);
    assert.deepEqual(c.removed, [...OLD_ALB_IDS].sort());
    assert.deepEqual(Object.keys(c.modified), [LIVE.service]);
    assert.deepEqual(c.modified[LIVE.service].sort(), ["DependsOn", "Properties.LoadBalancers"]);
  });

  it("no step touches the task definitions, IAM, database, storage or CloudFront ids", () => {
    const stable = Object.keys(resources(step1)).filter(
      (id) =>
        !id.startsWith("PrivateAlb") &&
        !OLD_ALB_IDS.includes(id) &&
        id !== LIVE.cdn &&
        id !== LIVE.service,
    );
    for (const [name, t] of [
      ["step 2", step2],
      ["step 3", step3],
    ] as const) {
      for (const id of stable) {
        assert.deepEqual(
          { ...res(t, id), Metadata: undefined },
          { ...res(step1, id), Metadata: undefined },
          `${name}: ${id}`,
        );
      }
    }
    for (const id of [LIVE.webTask, LIVE.migrateTask, LIVE.appSg]) {
      assert.ok(stable.includes(id), id);
    }
  });

  it("step 3: no internet ingress left; every other restriction exactly as before", () => {
    const withoutOldAlb = securityGroupRules(step1).filter(
      (r) => !r.startsWith("AlbSg ") && r !== "AppSg in tcp 3000 AlbSg",
    );
    assert.deepEqual(
      securityGroupRules(step3),
      [...withoutOldAlb, `PrivateAlbSg in tcp 80 ${TEST_VPC_ORIGIN_SG}`].sort(),
    );
    assert.ok(
      !securityGroupRules(step3).some((r) => / in .* (0\.0\.0\.0\/0|::\/0)$/.test(r)),
      "no ingress from anywhere",
    );
    assert.deepEqual(
      securityGroupRules(step3).filter((r) => r.startsWith("AppSg in")),
      ["AppSg in tcp 3000 PrivateAlbSg"],
    );
  });

  it("outputs: the VPC and VPC origin ids for the read-only lookup, and the step", () => {
    const outputs = (t: Template) => t.toJSON().Outputs as Json;
    for (const [name, t] of STEPS) {
      assert.ok(outputs(t).VpcId, name);
      assert.ok(outputs(t).VpcOriginId, name);
      assert.equal(outputs(t).AppUrl.Value["Fn::Join"][1][1]["Fn::GetAtt"][0], LIVE.cdn, name);
    }
    assert.equal(outputs(step1).OriginMigrationStep.Value, "1");
    assert.equal(outputs(step3).OriginMigrationStep.Value, "3");
  });
});

// ------------------------------------------------------------------------------------------------
// Stage 13: integrations wiring (-c integrationsKmsKeyArn) and the migration image (-c migrateImageTag)
// ------------------------------------------------------------------------------------------------
describe("Stage 13 integrations wiring and migration image", () => {
  const KEY_ARN =
    "arn:aws:kms:ap-southeast-2:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab";
  /** Auth + App with the given extra props (image v8 and one web container, like the live stack). */
  function build(extra: Partial<AppStackProps> = {}, account?: string) {
    const cdkJson = JSON.parse(readFileSync(path.join(__dirname, "..", "cdk.json"), "utf8"));
    const app = new App({ context: { ...cdkJson.context, stage: "dev" } });
    const env = { region: "ap-southeast-2", account };
    const auth = new AuthStack(app, "CredentialTrack-Auth-dev", {
      env,
      stage: "dev",
      appUrl: "http://localhost:3000",
    });
    const stack = new AppStack(app, "CredentialTrack-App-dev", {
      env,
      stage: "dev",
      auth,
      imageTag: "v8",
      desiredCount: 1,
      filesPublicKeyPem: PUBLIC_PEM,
      lambdaCode: "stub",
      ...extra,
    });
    return {
      app: Template.fromStack(stack).toJSON() as Json,
      auth: Template.fromStack(auth).toJSON() as Json,
    };
  }
  // Built in a hook, not while the tests are being defined: a build error must FAIL these tests
  // (an error at definition time makes node:test skip the whole block and still report 0 failures).
  let base: ReturnType<typeof build>;
  let wired: ReturnType<typeof build>;
  before(() => {
    base = build();
    wired = build({ integrations: { kmsKeyArn: KEY_ARN } });
  });
  const container = (t: Json, prefix: string): Json => {
    const found = Object.entries(t.Resources as Json).filter(
      ([id, r]) => id.startsWith(prefix) && (r as Json).Type === "AWS::ECS::TaskDefinition",
    );
    assert.equal(found.length, 1, prefix);
    return (found[0][1] as Json).Properties.ContainerDefinitions[0];
  };
  const names = (list: Json[] | undefined) => (list ?? []).map((e) => e.Name as string).sort();
  /** Ids of resources that differ between two templates (added, removed or changed). */
  const changed = (a: Json, b: Json) =>
    [...new Set([...Object.keys(a.Resources), ...Object.keys(b.Resources)])]
      .filter((id) => JSON.stringify(a.Resources[id]) !== JSON.stringify(b.Resources[id]))
      .sort();

  it("without the new settings nothing changes: no INTEGRATIONS_*, the same three migration secrets", () => {
    assert.deepEqual(build({ migrateImageTag: undefined, integrations: undefined }), base);
    // The default migration image IS the web image: naming it explicitly changes nothing.
    assert.deepEqual(build({ migrateImageTag: "v8" }), base);
    const web = container(base.app, "WebTask");
    assert.ok(!names(web.Environment).some((n) => n.startsWith("INTEGRATIONS_")));
    assert.deepEqual(names(container(base.app, "MigrateTask").Secrets), [
      "CT_APP_DB_PASSWORD",
      "CT_OWNER_DB_PASSWORD",
      "DB_MASTER_PASSWORD",
    ]);
  });

  it("migrateImageTag changes ONLY the migration task's image", () => {
    const t = build({ migrateImageTag: "v9" });
    assert.deepEqual(changed(base.app, t.app), [
      Object.keys(base.app.Resources).find(
        (id) =>
          id.startsWith("MigrateTask") &&
          base.app.Resources[id].Type === "AWS::ECS::TaskDefinition",
      ),
    ]);
    assert.match(JSON.stringify(container(t.app, "MigrateTask").Image), /migrate-v9/);
    assert.match(JSON.stringify(container(t.app, "WebTask").Image), /app-v8/);
    assert.deepEqual(t.auth, base.auth);
  });

  it("migrateImageTag must be a tag, and only together with imageTag", () => {
    assert.equal(resolveMigrateImageTag("v8", undefined), "v8");
    assert.equal(resolveMigrateImageTag(undefined, undefined), "none");
    assert.equal(resolveMigrateImageTag("v8", "v9"), "v9");
    for (const bad of ["", "-v9", "v9 ", "v9/x", 9, null]) {
      assert.throws(
        () => resolveMigrateImageTag("v8", bad),
        /migrateImageTag must be/,
        String(bad),
      );
    }
    assert.throws(() => resolveMigrateImageTag(undefined, "v9"), /needs -c imageTag/);
  });

  it("the web container gets exactly the four INTEGRATIONS_* settings, all from known values", () => {
    const env = container(wired.app, "WebTask").Environment as Json[];
    const value = (name: string) => env.find((e) => e.Name === name)?.Value;
    assert.deepEqual(
      names(env).filter((n) => n.startsWith("INTEGRATIONS_")),
      [
        "INTEGRATIONS_AWS_REGION",
        "INTEGRATIONS_COGNITO_USER_POOL_ID",
        "INTEGRATIONS_DRIVER",
        "INTEGRATIONS_KMS_KEY_ARN",
      ],
    );
    assert.equal(value("INTEGRATIONS_DRIVER"), "aws");
    assert.equal(value("INTEGRATIONS_AWS_REGION"), "ap-southeast-2");
    assert.equal(value("INTEGRATIONS_KMS_KEY_ARN"), KEY_ARN);
    // The pool id is the last part of the issuer URL the Auth stack already exports.
    const pool = value("INTEGRATIONS_COGNITO_USER_POOL_ID");
    assert.equal(pool["Fn::Select"][0], 3);
    assert.equal(pool["Fn::Select"][1]["Fn::Split"][0], "/");
    assert.ok(JSON.stringify(pool["Fn::Select"][1]["Fn::Split"][1]).includes("Fn::ImportValue"));
    // Every other web setting and secret is unchanged.
    const before = container(base.app, "WebTask");
    const after = container(wired.app, "WebTask");
    assert.deepEqual(
      env.filter((e) => !e.Name.startsWith("INTEGRATIONS_")),
      before.Environment,
    );
    assert.deepEqual(after.Secrets, before.Secrets);
  });

  it("the migration task gets the four passwords by their fixed names (same names as the integrations stack)", () => {
    const secrets = container(wired.app, "MigrateTask").Secrets as Json[];
    assert.deepEqual(names(secrets), [
      "CT_APP_DB_PASSWORD",
      "CT_AUTOMATION_DB_PASSWORD",
      "CT_INTEGRATION_API_DB_PASSWORD",
      "CT_INTEGRATION_INGEST_DB_PASSWORD",
      "CT_INTEGRATION_PROCESSOR_DB_PASSWORD",
      "CT_OWNER_DB_PASSWORD",
      "DB_MASTER_PASSWORD",
    ]);
    const variable: Record<string, string> = {
      ingest: "CT_INTEGRATION_INGEST_DB_PASSWORD",
      api: "CT_INTEGRATION_API_DB_PASSWORD",
      processor: "CT_INTEGRATION_PROCESSOR_DB_PASSWORD",
      automation: "CT_AUTOMATION_DB_PASSWORD",
    };
    assert.deepEqual(Object.keys(variable).sort(), [...DATABASE_PASSWORD_ROLES].sort());
    for (const role of DATABASE_PASSWORD_ROLES) {
      const from = JSON.stringify(secrets.find((s) => s.Name === variable[role])!.ValueFrom);
      assert.ok(
        from.endsWith(`:secret:${databasePasswordSecretName("dev", role)}"]]}`),
        `${role}: ${from}`,
      );
    }
    // The migration container still has no password in its plain settings.
    for (const e of container(wired.app, "MigrateTask").Environment as Json[]) {
      assert.ok(!/PASSWORD/.test(e.Name), e.Name);
    }
  });

  it("the migration task's execution role may read exactly those four more secrets", () => {
    const policies = (t: Json) =>
      Object.entries(t.Resources as Json)
        .filter(
          ([id, r]) =>
            id.startsWith("MigrateTaskExecutionRoleDefaultPolicy") &&
            (r as Json).Type === "AWS::IAM::Policy",
        )
        .flatMap(([, r]) => (r as Json).Properties.PolicyDocument.Statement as Statement[]);
    const reads = (t: Json) =>
      policies(t)
        .filter((s) => asList(s.Action).includes("secretsmanager:GetSecretValue"))
        .flatMap((s) => asList(s.Resource as unknown[]))
        .map((r) => JSON.stringify(r));
    const added = reads(wired.app).filter((r) => !reads(base.app).includes(r));
    assert.equal(added.length, 4);
    for (const role of DATABASE_PASSWORD_ROLES) {
      assert.equal(
        added.filter((r) => r.includes(`:secret:${databasePasswordSecretName("dev", role)}-??????`))
          .length,
        1,
        role,
      );
    }
    for (const r of added) assert.ok(!/\*/.test(r), r);
    // Nothing else is granted: same actions as before.
    const actions = (t: Json) => [...new Set(policies(t).flatMap((s) => asList(s.Action)))].sort();
    assert.deepEqual(actions(wired.app), actions(base.app));
  });

  it("the integrations setting changes only the two task definitions and the migration execution policy", () => {
    const ids = changed(base.app, wired.app);
    assert.equal(ids.length, 3, ids.join(", "));
    assert.ok(ids.some((id) => id.startsWith("WebTask")));
    assert.ok(ids.some((id) => id.startsWith("MigrateTaskExecutionRoleDefaultPolicy")));
    assert.ok(ids.some((id) => id.startsWith("MigrateTask") && !id.includes("ExecutionRole")));
    // No new resources or outputs, and the web task role (S3 rights) is untouched.
    assert.deepEqual(
      Object.keys(wired.app.Resources).sort(),
      Object.keys(base.app.Resources).sort(),
    );
    assert.deepEqual(wired.app.Outputs, base.app.Outputs);
    // The Auth stack is byte for byte the same: no new cross-stack export.
    assert.deepEqual(wired.auth, base.auth);
  });

  it("integrationsKmsKeyArn must be a key ARN in this region (and account, when known)", () => {
    assert.equal(checkIntegrationsKmsKeyArn(KEY_ARN, "ap-southeast-2"), KEY_ARN);
    assert.equal(checkIntegrationsKmsKeyArn(KEY_ARN, "ap-southeast-2", "123456789012"), KEY_ARN);
    const bad: [unknown, RegExp][] = [
      [undefined, /must be a KMS key ARN/],
      ["", /must be a KMS key ARN/],
      ["arn:aws:kms:ap-southeast-2:123456789012:alias/signing", /must be a KMS key ARN/],
      ["1234abcd-12ab-34cd-56ef-1234567890ab", /must be a KMS key ARN/],
      [KEY_ARN.replace("ap-southeast-2", "us-east-1"), /must be in ap-southeast-2/],
    ];
    for (const [value, error] of bad) {
      assert.throws(
        () => checkIntegrationsKmsKeyArn(value, "ap-southeast-2"),
        error,
        String(value),
      );
    }
    assert.throws(
      () => checkIntegrationsKmsKeyArn(KEY_ARN, "ap-southeast-2", "210987654321"),
      /this stack's AWS account/,
    );
    // The stack itself refuses them (not only bin/).
    assert.throws(() => build({ integrations: { kmsKeyArn: "alias/x" } }), /must be a KMS key ARN/);
    assert.throws(
      () => build({ integrations: { kmsKeyArn: KEY_ARN } }, "210987654321"),
      /this stack's AWS account/,
    );
    build({ integrations: { kmsKeyArn: KEY_ARN } }, "123456789012");
  });
});

describe("origin migration step 0 (not started; Stage 13 deploys without Option B)", () => {
  /** The 8 resources step 1 adds for the internal load balancer (none may exist at step 0). */
  const OPTION_B = [
    "PrivateAlbSg",
    "PrivateAlbSgtoCredentialTrackAppdevAppSg",
    "AppSgfromCredentialTrackAppdevPrivateAlbSg",
    "PrivateAlb",
    "PrivateAlbPrivateHttp",
    "PrivateAlbPrivateHttpFromCloudFrontRule",
    "AppVpcOrigin",
    "PrivateWebTargets",
  ];
  const OPTION_B_OUTPUTS = ["OriginMigrationStep", "VpcId", "VpcOriginId"];
  const KEY_ARN =
    "arn:aws:kms:ap-southeast-2:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab";
  /** Auth + App like the live stack (image v8, one web container), with extra props. */
  function build(extra: Partial<AppStackProps> = {}) {
    const cdkJson = JSON.parse(readFileSync(path.join(__dirname, "..", "cdk.json"), "utf8"));
    const app = new App({ context: { ...cdkJson.context, stage: "dev" } });
    const env = { region: "ap-southeast-2" };
    const auth = new AuthStack(app, "CredentialTrack-Auth-dev", {
      env,
      stage: "dev",
      appUrl: "http://localhost:3000",
    });
    const stack = new AppStack(app, "CredentialTrack-App-dev", {
      env,
      stage: "dev",
      auth,
      imageTag: "v8",
      desiredCount: 1,
      filesPublicKeyPem: PUBLIC_PEM,
      lambdaCode: "stub",
      ...extra,
    });
    return {
      app: Template.fromStack(stack).toJSON() as Json,
      auth: Template.fromStack(auth).toJSON() as Json,
    };
  }
  // Built in a hook so that a build error FAILS these tests (see the Stage 13 block above).
  let step0: Template;
  let s0: { app: Json; auth: Json };
  let s1: { app: Json; auth: Json };
  let s0wired: { app: Json; auth: Json };
  before(() => {
    step0 = synth("dev", { step: 0 });
    s0 = build({ originMigration: { step: 0 } });
    s1 = build({ originMigration: { step: 1 } });
    s0wired = build({
      originMigration: { step: 0 },
      migrateImageTag: "v9",
      integrations: { kmsKeyArn: KEY_ARN },
    });
  });
  const optionBIds = (t: Json) =>
    Object.keys(t.Resources).filter((id) =>
      OPTION_B.some((name) => new RegExp(`^${name}[0-9A-F]{8,}$`).test(id)),
    );

  it("step 0 has no internal load balancer, VPC origin or their outputs", () => {
    assert.deepEqual(optionBIds(s0.app), []);
    assert.equal(optionBIds(s1.app).length, OPTION_B.length, "step 1 has all eight");
    assert.deepEqual(ofType(step0, "AWS::CloudFront::VpcOrigin"), []);
    const balancers = ofType(step0, "AWS::ElasticLoadBalancingV2::LoadBalancer");
    assert.deepEqual(
      balancers.map(([id, r]) => [id, r.Properties.Scheme]),
      [[LIVE.alb, "internet-facing"]],
    );
    for (const name of OPTION_B_OUTPUTS) {
      assert.ok(!(name in (s0.app.Outputs ?? {})), name);
      assert.ok(name in s1.app.Outputs, `step 1 still has ${name}`);
    }
    assert.ok(!rulesOf(step0, "PrivateAlbSg").length);
    assert.ok(!securityGroupRules(step0).some((r) => r.includes("PrivateAlbSg")));
  });

  it("from step 1 to step 0 only the eight resources, three outputs and the service's target list differ", () => {
    const c = templateChanges(step1, step0);
    assert.deepEqual(c.added, []);
    assert.deepEqual(
      c.removed.map((id) => id.replace(/[0-9A-F]{8,}$/, "")).sort(),
      [...OPTION_B].sort(),
    );
    assert.deepEqual(Object.keys(c.modified), [LIVE.service]);
    const paths = c.modified[LIVE.service];
    assert.ok(
      paths.every((p) => p.startsWith("Properties.LoadBalancers") || p === "DependsOn"),
      paths.join(", "),
    );
    assert.deepEqual(serviceTargetGroups(step0), [LIVE.albTargets]);
    // The service no longer waits for the internal listener rule; nothing else in its order changes.
    const dependsOn = (t: Template): string[] => res(t, LIVE.service).DependsOn;
    assert.deepEqual(
      dependsOn(step0),
      dependsOn(step1).filter((id) => !id.startsWith("PrivateAlbPrivateHttpFromCloudFrontRule")),
    );
    assert.equal(dependsOn(step1).length - dependsOn(step0).length, 1);
    assert.ok(dependsOn(step0).includes(LIVE.albRule));
    assert.deepEqual(
      Object.keys(s1.app.Outputs)
        .filter((k) => !(k in s0.app.Outputs))
        .sort(),
      OPTION_B_OUTPUTS,
    );
    // Auth is byte for byte the same.
    assert.deepEqual(s0.auth, s1.auth);
  });

  it("step 0 keeps the live public load balancer path unchanged (same ids, CloudFront origin)", () => {
    for (const id of OLD_ALB_IDS) assert.ok(id in resources(step0), id);
    assert.deepEqual(cdnOrigin(step0), cdnOrigin(step1));
    assert.deepEqual(res(step0, LIVE.alb), res(step1, LIVE.alb));
    assert.deepEqual(res(step0, LIVE.cdn), res(step1, LIVE.cdn));
  });

  it("step 0 refuses vpcOriginSgId (in bin/ and in the stack)", () => {
    assert.throws(
      () => resolveOriginMigration({ originStep: 0, vpcOriginSgId: TEST_VPC_ORIGIN_SG }),
      /only used from originStep=2/,
    );
    assert.throws(
      () => build({ originMigration: { step: 0, vpcOriginSgId: TEST_VPC_ORIGIN_SG } }),
      /only used from originStep=2/,
    );
  });

  it("at step 0 the integrations settings still change only the intended three App resources", () => {
    const ids = [
      ...new Set([...Object.keys(s0.app.Resources), ...Object.keys(s0wired.app.Resources)]),
    ]
      .filter(
        (id) => JSON.stringify(s0.app.Resources[id]) !== JSON.stringify(s0wired.app.Resources[id]),
      )
      .map((id) => id.replace(/[0-9A-F]{8}$/, ""))
      .sort();
    assert.deepEqual(ids, ["MigrateTask", "MigrateTaskExecutionRoleDefaultPolicy", "WebTask"]);
    assert.deepEqual(s0wired.app.Outputs, s0.app.Outputs);
    assert.deepEqual(s0wired.auth, s0.auth);
    assert.deepEqual(optionBIds(s0wired.app), []);
  });
});

describe("database protection (C1b: dev holds the production data)", () => {
  let throwaway: Template;
  before(() => {
    throwaway = synth("rehearsal");
  });
  const db = (t: Template) => one(t, "AWS::RDS::DBInstance", "Database");

  for (const [name, t, retention] of [
    ["dev", () => dev, 1],
    ["prod", () => prod, 7],
  ] as const) {
    it(`${name}: deletion protection, snapshot on delete, backups kept; retention unchanged (${retention} d)`, () => {
      const r = db(t());
      assert.equal(r.Properties.DeletionProtection, true);
      assert.equal(r.Properties.DeleteAutomatedBackups, false);
      assert.equal(r.DeletionPolicy, "Snapshot");
      assert.equal(r.UpdateReplacePolicy, "Snapshot");
      // Not part of this change: CloudFormation rates a retention change a conditional replacement.
      assert.equal(r.Properties.BackupRetentionPeriod, retention);
    });
  }

  it("a throwaway stage keeps the cheap settings (1 day, no protection, deleted with the stack)", () => {
    const r = db(throwaway);
    assert.equal(r.Properties.BackupRetentionPeriod, 1);
    assert.equal(r.Properties.DeletionProtection, false);
    assert.equal(r.Properties.DeleteAutomatedBackups, true);
    assert.equal(r.DeletionPolicy, "Delete");
    assert.equal(r.UpdateReplacePolicy, "Delete");
  });

  it("dev differs from a throwaway stage only in the three protections", () => {
    // The master secret's logical id embeds the stack name (and a hash of it).
    const norm = (v: unknown) =>
      JSON.stringify(v).replace(/"Ref":"[A-Za-z]+DatabaseSecret[0-9A-Fa-f]+"/g, '"Ref":"S"');
    const a = db(dev);
    const b = db(throwaway);
    const differing = [...new Set([...Object.keys(a.Properties), ...Object.keys(b.Properties)])]
      .filter((k) => norm(a.Properties[k]) !== norm(b.Properties[k]))
      .sort();
    assert.deepEqual(differing, ["DeleteAutomatedBackups", "DeletionProtection"]);
    const attrs = (r: Json) =>
      Object.keys(r)
        .filter((k) => k !== "Properties")
        .sort();
    assert.deepEqual(attrs(a), attrs(b));
    for (const k of attrs(a)) {
      if (k === "DeletionPolicy" || k === "UpdateReplacePolicy") continue;
      assert.equal(norm(a[k]), norm(b[k]), k);
    }
  });
});

describe("ECR lifecycle policy (C1c: rollback images v8 and the Stage 13 images s13)", () => {
  interface Rule {
    rulePriority: number;
    description?: string;
    selection: {
      tagStatus: "tagged" | "untagged" | "any";
      tagPatternList?: string[];
      countType: string;
      countNumber: number;
    };
    action: { type: string };
  }
  interface Image {
    tags: string[];
    pushed: number;
  }
  const policy = (t: Template): { rules: Rule[] } =>
    JSON.parse(
      one(t, "AWS::ECR::Repository", "Repository").Properties.LifecyclePolicy.LifecyclePolicyText,
    );

  /**
   * A small model of ECR's documented evaluation: rules run from the lowest rulePriority; a
   * "tagged" rule selects only images carrying EVERY tag of its tagPatternList (exact tags here:
   * the policy uses no wildcards); an image selected by a rule is never considered by a
   * lower-priority rule; imageCountMoreThan keeps the newest countNumber of its selection.
   */
  function expired(rules: Rule[], images: Image[]): string[] {
    const claimed = new Set<Image>();
    const gone: string[] = [];
    for (const r of [...rules].sort((a, b) => a.rulePriority - b.rulePriority)) {
      const sel = r.selection;
      assert.equal(sel.countType, "imageCountMoreThan");
      assert.equal(r.action.type, "expire");
      const selected = images.filter((img) => {
        if (claimed.has(img)) return false;
        if (sel.tagStatus === "untagged") return img.tags.length === 0;
        if (sel.tagStatus === "tagged") {
          return (
            img.tags.length > 0 && (sel.tagPatternList ?? []).every((p) => img.tags.includes(p))
          );
        }
        return true;
      });
      for (const img of selected) claimed.add(img);
      const newestFirst = [...selected].sort((a, b) => b.pushed - a.pushed);
      for (const img of newestFirst.slice(sel.countNumber)) gone.push(img.tags.join(",") || "-");
    }
    return gone;
  }

  for (const [name, t] of [
    ["dev", () => dev],
    ["prod", () => prod],
  ] as const) {
    it(`${name}: rules 1-4 keep the v8 and s13 images (one tag each); rule 5 is the old rule`, () => {
      const rules = [...policy(t()).rules].sort((a, b) => a.rulePriority - b.rulePriority);
      assert.equal(rules.length, 5);
      for (const [i, tag] of ["app-v8", "migrate-v8", "app-s13", "migrate-s13"].entries()) {
        assert.deepEqual(rules[i], {
          rulePriority: i + 1,
          description: `Keep the rollback image ${tag}`,
          selection: {
            tagStatus: "tagged",
            tagPatternList: [tag],
            countType: "imageCountMoreThan",
            countNumber: ROLLBACK_KEEP_COUNT,
          },
          action: { type: "expire" },
        });
      }
      // The rest is unchanged: any tag status, more than 10, expire - and it runs last.
      assert.deepEqual(rules[4], {
        rulePriority: 5,
        description: "Keep the last 10 images",
        selection: { tagStatus: "any", countType: "imageCountMoreThan", countNumber: 10 },
        action: { type: "expire" },
      });
    });
  }

  it("the protected tags are exactly the v8 rollback images and the s13 images, kept generously", () => {
    assert.deepEqual([...ROLLBACK_IMAGE_TAGS], ["app-v8", "migrate-v8", "app-s13", "migrate-s13"]);
    assert.ok(ROLLBACK_KEEP_COUNT >= 50);
  });

  it("pushing the s13 images and many more never expires the v8 or s13 images", () => {
    const images: Image[] = [
      { tags: ["migrate-v5"], pushed: 1 },
      { tags: ["migrate-v6"], pushed: 2 },
      { tags: ["app-v7", "app-v8"], pushed: 3 }, // app-v7 and app-v8 share one image today
      { tags: ["migrate-v7"], pushed: 4 },
      { tags: ["migrate-v8"], pushed: 5 },
      { tags: ["app-v9"], pushed: 6 },
      { tags: ["migrate-v9"], pushed: 7 },
      { tags: ["migrate-s13"], pushed: 8 },
      { tags: ["app-s13"], pushed: 9 },
      ...Array.from({ length: 30 }, (_, i) => ({ tags: [`app-x${i}`], pushed: 10 + i })),
      ...Array.from({ length: 5 }, (_, i) => ({ tags: [], pushed: 50 + i })),
    ];
    for (const t of [dev, prod]) {
      const gone = expired(policy(t).rules, images);
      for (const tag of ROLLBACK_IMAGE_TAGS) {
        assert.ok(!gone.some((g) => g.split(",").includes(tag)), `${tag} kept`);
      }
      // Everything else still follows "keep the newest 10": 44 - 4 protected - 10 = 30 expire.
      assert.equal(gone.length, images.length - 4 - 10);
      assert.ok(
        gone.includes("app-v9") && gone.includes("migrate-v5") && gone.includes("migrate-v9"),
      );
    }
  });

  it("the model is not vacuous: a single two-tag rule, or no rule, WOULD lose them", () => {
    const old = policy(dev).rules.filter((r) => r.selection.tagStatus === "any");
    const images: Image[] = [
      { tags: ["app-v8"], pushed: 1 },
      { tags: ["migrate-v8"], pushed: 2 },
      ...Array.from({ length: 12 }, (_, i) => ({ tags: [`app-v9-${i}`], pushed: 10 + i })),
    ];
    const lost = (rules: Rule[]) => {
      const gone = expired(rules, images);
      return gone.includes("app-v8") && gone.includes("migrate-v8");
    };
    assert.ok(lost(old));
    const combined: Rule = {
      rulePriority: 1,
      selection: {
        tagStatus: "tagged",
        tagPatternList: ["app-v8", "migrate-v8"],
        countType: "imageCountMoreThan",
        countNumber: ROLLBACK_KEEP_COUNT,
      },
      action: { type: "expire" },
    };
    assert.ok(lost([combined, { ...old[0], rulePriority: 2 }]));
  });
});
