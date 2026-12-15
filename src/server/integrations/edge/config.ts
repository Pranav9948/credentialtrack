import "server-only";
import { createDynamoClient, createDynamoEdgeStore, type DynamoSend } from "./dynamodb";
import { FakeEdgeStore } from "./fake";
import { DEFAULT_RATE_LIMITS, type RateKind } from "./policy";
import { MAX_RATE_LIMIT, type EdgeStore } from "./store";

/**
 * Which edge store the webhook ingest (and later the external API) uses. Server-only variables:
 *
 *   INTEGRATIONS_EDGE_DRIVER      "fake" | "dynamodb". Unset: "fake" outside production; in
 *                                 production unset is MISCONFIGURED (no silent in-memory store).
 *   INTEGRATIONS_EDGE_TABLE       dynamodb: the table name (credentialtrack-<stage>-integration-edge)
 *   INTEGRATIONS_AWS_REGION       dynamodb: e.g. ap-southeast-2
 *   INTEGRATIONS_RATE_LIMIT_WEBHOOK / _API_READ / _API_WRITE   optional, per integration and minute
 *
 * Rules: the fake is refused in production; dynamodb never falls back to the fake; problems name
 * variables, never values. A misconfigured edge means the caller must answer 503 (fail closed).
 */
type Env = Record<string, string | undefined>;

export interface EdgeSettings {
  edge: EdgeStore;
  limits: Record<RateKind, number>;
}

export type EdgeResolution =
  { status: "ready"; settings: EdgeSettings } | { status: "misconfigured"; problems: string[] };

const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const TABLE = /^[A-Za-z0-9_.-]{3,255}$/;
const LIMIT_VARIABLES: Record<RateKind, string> = {
  webhook: "INTEGRATIONS_RATE_LIMIT_WEBHOOK",
  api_read: "INTEGRATIONS_RATE_LIMIT_API_READ",
  api_write: "INTEGRATIONS_RATE_LIMIT_API_WRITE",
};

export function resolveEdge(
  env: Env = process.env,
  deps: { dynamoSend?: DynamoSend; fake?: () => FakeEdgeStore } = {},
): EdgeResolution {
  const problems: string[] = [];
  const production = env.NODE_ENV === "production";

  const limits = { ...DEFAULT_RATE_LIMITS };
  for (const kind of Object.keys(LIMIT_VARIABLES) as RateKind[]) {
    const raw = env[LIMIT_VARIABLES[kind]]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < 1 || value > MAX_RATE_LIMIT) {
      problems.push(`${LIMIT_VARIABLES[kind]} must be a whole number between 1 and 100000`);
    } else {
      limits[kind] = value;
    }
  }

  const driver = env.INTEGRATIONS_EDGE_DRIVER?.trim() || (production ? "" : "fake");
  if (driver === "fake") {
    if (production) problems.push("INTEGRATIONS_EDGE_DRIVER=fake is not allowed in production");
    if (problems.length > 0) return { status: "misconfigured", problems };
    return {
      status: "ready",
      settings: { edge: deps.fake?.() ?? new FakeEdgeStore({ env }), limits },
    };
  }
  if (driver === "dynamodb") {
    const table = env.INTEGRATIONS_EDGE_TABLE?.trim() ?? "";
    const region = env.INTEGRATIONS_AWS_REGION?.trim() ?? "";
    if (!TABLE.test(table)) problems.push("INTEGRATIONS_EDGE_TABLE must be a DynamoDB table name");
    if (!REGION.test(region)) {
      problems.push("INTEGRATIONS_AWS_REGION must be an AWS region such as ap-southeast-2");
    }
    if (problems.length > 0) return { status: "misconfigured", problems };
    const send = deps.dynamoSend ?? createDynamoClient(region);
    return { status: "ready", settings: { edge: createDynamoEdgeStore(send, table), limits } };
  }
  problems.push(
    production
      ? "INTEGRATIONS_EDGE_DRIVER must be dynamodb in production"
      : "INTEGRATIONS_EDGE_DRIVER must be fake or dynamodb",
  );
  return { status: "misconfigured", problems };
}
