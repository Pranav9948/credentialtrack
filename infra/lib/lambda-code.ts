import * as path from "node:path";
import type { Duration } from "aws-cdk-lib";
import type * as ec2 from "aws-cdk-lib/aws-ec2";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import type * as logs from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";

/** Repository root (infra/lib -> ../..): the Lambda sources live in src/lambda. */
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

/**
 * "bundle" (default, `cdk synth`): esbuild bundles the real source from src/lambda, exactly like
 * the local worker runs it (react-server condition so `server-only` resolves; `@/` paths from
 * tsconfig.json). The AWS SDK is BUNDLED (pinned by package-lock.json), not taken from the runtime.
 * "stub" (`-c lambdaCode=stub`, infrastructure tests): a one-line placeholder, same settings.
 */
export type LambdaCodeMode = "bundle" | "stub";

export interface AppFunctionProps {
  /** File in src/lambda, e.g. "report-export-worker.ts". */
  entry: string;
  /** Exported handler name. */
  handler: string;
  description: string;
  memorySize: number;
  timeout: Duration;
  environment: Record<string, string>;
  logGroup: logs.ILogGroup;
  vpc?: ec2.IVpc;
  vpcSubnets?: ec2.SubnetSelection;
  securityGroups?: ec2.ISecurityGroup[];
  /** Lambda's own retries of an asynchronous invocation (0-2). */
  retryAttempts: number;
  maxEventAge?: Duration;
  /** Most copies running at once. Unset: no limit of its own. */
  reservedConcurrentExecutions?: number;
}

export function appFunction(
  scope: Construct,
  id: string,
  mode: LambdaCodeMode,
  props: AppFunctionProps,
): lambda.Function {
  const common = {
    description: props.description,
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    memorySize: props.memorySize,
    timeout: props.timeout,
    environment: props.environment,
    logGroup: props.logGroup,
    vpc: props.vpc,
    vpcSubnets: props.vpcSubnets,
    securityGroups: props.securityGroups,
    allowPublicSubnet: false,
    retryAttempts: props.retryAttempts,
    maxEventAge: props.maxEventAge,
    reservedConcurrentExecutions: props.reservedConcurrentExecutions,
  };
  if (mode === "stub") {
    return new lambda.Function(scope, id, {
      ...common,
      code: lambda.Code.fromInline("exports.handler = async () => ({ stub: true });"),
      handler: "index.handler",
    });
  }
  return new NodejsFunction(scope, id, {
    ...common,
    entry: path.join(REPO_ROOT, "src", "lambda", props.entry),
    handler: props.handler,
    projectRoot: REPO_ROOT,
    depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
    bundling: {
      format: OutputFormat.CJS,
      target: "node22",
      minify: true,
      sourceMap: true,
      tsconfig: path.join(REPO_ROOT, "tsconfig.json"),
      // Bundle the pinned AWS SDK; pg-native is optional in node-postgres and not used.
      externalModules: ["pg-native"],
      esbuildArgs: { "--conditions": "react-server" },
    },
  });
}
