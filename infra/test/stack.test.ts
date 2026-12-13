/**
 * Infrastructure definition tests (Stage 12.10). Pure synthesis: no AWS calls, no credentials.
 * Run: `npm test` in infra/ (node --test with tsx). Lambdas use placeholder code ("stub").
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { AppStack } from "../lib/app-stack";
import { AuthStack } from "../lib/auth-stack";
import { CORP_FUNCTION_CODE } from "../lib/file-storage";
import { parseFilesPublicKeyPem } from "../lib/files-public-key";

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

function synth(stage: string): Template {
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

/** "AppSg" from { "Fn::GetAtt": ["AppSg1234ABCD", "GroupId"] } (logical id without CDK's hash). */
function sgName(ref: unknown): string | undefined {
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
    // Every rule in the stack. The only internet-facing one is the load balancer's HTTP 80 (its
    // listener only forwards requests carrying CloudFront's secret header).
    assert.deepEqual(securityGroupRules(dev), [
      "AlbSg in tcp 80 0.0.0.0/0",
      "AlbSg out tcp 3000 AppSg",
      "AppSg in tcp 3000 AlbSg",
      "AppSg out -1 all 0.0.0.0/0",
      "DbSg in tcp 5432 AppSg",
      "DbSg in tcp 5432 ExportWorkerSecurityGroup",
      "DbSg out icmp 252-86 255.255.255.255/32",
      "ExportWorkerSecretsEndpointSecurityGroup in tcp 443 AppSg",
      "ExportWorkerSecretsEndpointSecurityGroup in tcp 443 ExportWorkerSecurityGroup",
      "ExportWorkerSecretsEndpointSecurityGroup out icmp 252-86 255.255.255.255/32",
      "ExportWorkerSecurityGroup out tcp 443 0.0.0.0/0",
      "ExportWorkerSecurityGroup out tcp 5432 DbSg",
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
