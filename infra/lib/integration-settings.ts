/**
 * Settings of the integrations stack (Stage 13.8; docs/stage-13.8-implementation-plan.md).
 *
 * The stack does not reference the App and Auth stacks. It gets their ids as `-c name=value`, so it
 * can be deployed without them. Every value is checked here: a wrong or missing one stops the synth
 * with a message that names it. Values are never printed.
 */
export interface IntegrationSettings {
  vpcId: string;
  /** The two isolated (database) subnets. The first one also gets the KMS endpoint. */
  subnetIds: string[];
  /** Route tables of those subnets, for the DynamoDB gateway endpoint. */
  routeTableIds: string[];
  databaseHost: string;
  databaseSgId: string;
  /** The web and migration containers: they call KMS through the same private name. */
  appSgId: string;
  /** Security group of the existing Secrets Manager endpoint. */
  secretsEndpointSgId: string;
  userPoolId: string;
  /** Task role of the web container (name, not ARN). */
  webTaskRoleName: string;
}

const id = (prefix: string) => new RegExp(`^${prefix}-[0-9a-f]{8,17}$`);

const SINGLE = {
  vpcId: id("vpc"),
  databaseHost: /^[a-z0-9][a-z0-9.-]{1,200}\.rds\.amazonaws\.com$/,
  databaseSgId: id("sg"),
  appSgId: id("sg"),
  secretsEndpointSgId: id("sg"),
  userPoolId: /^ap-southeast-2_[0-9A-Za-z]{1,40}$/,
  webTaskRoleName: /^[A-Za-z0-9+=,.@_-]{1,64}$/,
} as const;

/** `count`: how many different ids are allowed. */
const LISTS = {
  subnetIds: { pattern: id("subnet"), count: [2] },
  routeTableIds: { pattern: id("rtb"), count: [1, 2] },
} as const;

/** Reads the settings from CDK context values; throws one error that names every problem. */
export function integrationSettings(read: (name: string) => unknown): IntegrationSettings {
  const bad: string[] = [];
  const text = (name: string) => {
    const value = read(name);
    return typeof value === "string" ? value.trim() : "";
  };
  const single = (name: keyof typeof SINGLE) => {
    const value = text(name);
    if (!SINGLE[name].test(value)) bad.push(name);
    return value;
  };
  const list = (name: keyof typeof LISTS) => {
    const { pattern, count } = LISTS[name];
    const values = text(name)
      .split(",")
      .map((v) => v.trim());
    const different = new Set(values).size;
    if (
      !values.every((v) => pattern.test(v)) ||
      different !== values.length ||
      !(count as readonly number[]).includes(different)
    ) {
      bad.push(name);
    }
    return values;
  };
  const settings: IntegrationSettings = {
    vpcId: single("vpcId"),
    subnetIds: list("subnetIds"),
    routeTableIds: list("routeTableIds"),
    databaseHost: single("databaseHost"),
    databaseSgId: single("databaseSgId"),
    appSgId: single("appSgId"),
    secretsEndpointSgId: single("secretsEndpointSgId"),
    userPoolId: single("userPoolId"),
    webTaskRoleName: single("webTaskRoleName"),
  };
  if (bad.length > 0) {
    throw new Error(
      `Missing or badly formed: ${bad.join(", ")}. Pass each one as -c name=value ` +
        "(infra/lib/integration-settings.ts).",
    );
  }
  return settings;
}
