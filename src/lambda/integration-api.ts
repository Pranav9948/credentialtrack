import pg from "pg";
import {
  createApiService,
  type ApiRequest,
  type ApiService,
} from "@/server/integrations/api/service";
import { safeErrorInfo } from "@/server/integrations/api/errors";
import { createPgApiStore, type ApiPool } from "@/server/integrations/api/store";
import { resolveEdge } from "@/server/integrations/edge/config";
import { logger } from "@/server/log/logger";
import { AwsConfigError, loadDatabasePassword } from "./aws-runtime";

/**
 * The external API's Lambda (Stage 13.7) - SOURCE only; wired and deployed in 13.8. It turns an
 * HTTP API event (payload format 2.0) into a request for the API service.
 *
 * Settings: DATABASE_URL (the API role, without a password), DB_SECRET_ARN (its password), and
 * the edge settings (INTEGRATIONS_EDGE_*, INTEGRATIONS_RATE_LIMIT_API_*). Anything missing: 503.
 */
export interface HttpApiEvent {
  routeKey?: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  pathParameters?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext?: {
    requestId?: string;
    authorizer?: { lambda?: { clientId?: unknown; scopes?: unknown; expiresAt?: unknown } | null };
  };
}
export interface HttpApiResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const CLIENT_ID = /^[A-Za-z0-9_+]{1,128}$/;
const REQUEST_ID = /^[A-Za-z0-9=_-]{1,128}$/;

/** Who calls: only from the authorizer's result, never from a header. */
export function callerOf(event: HttpApiEvent): ApiRequest["caller"] {
  const found = event.requestContext?.authorizer?.lambda;
  if (typeof found?.clientId !== "string" || !CLIENT_ID.test(found.clientId)) return null;
  if (typeof found.scopes !== "string") return null;
  // API Gateway may hand the number over as text.
  if (!/^\d{10}$/.test(String(found.expiresAt))) return null;
  return {
    clientId: found.clientId,
    scopes: found.scopes.split(" ").filter(Boolean),
    expiresAt: Number(found.expiresAt),
  };
}

export function toApiRequest(event: HttpApiEvent): ApiRequest {
  const headers = new Map(
    Object.entries(event.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const id = event.requestContext?.requestId ?? "";
  return {
    routeKey: event.routeKey ?? "",
    pathParameters: event.pathParameters ?? {},
    query: new URLSearchParams(event.rawQueryString ?? ""),
    headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
    rawBody: Buffer.from(event.body ?? "", event.isBase64Encoded ? "base64" : "utf8"),
    caller: callerOf(event),
    requestId: REQUEST_ID.test(id) ? id : "unknown",
  };
}

export function createApiHandler(getService: () => Promise<ApiService>) {
  return async (event: HttpApiEvent): Promise<HttpApiResult> => {
    const request = toApiRequest(event);
    const { requestId } = request;
    let service: ApiService;
    try {
      service = await getService();
    } catch (error) {
      const reason =
        error instanceof AwsConfigError
          ? { code: error.code }
          : { code: "startup_failed", ...safeErrorInfo(error) };
      logger.error(
        { component: "external-api", requestId, ...reason },
        "The external API cannot start",
      );
      return {
        statusCode: 503,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "retry-after": "30",
          "x-request-id": requestId,
        },
        body: JSON.stringify({
          error: { code: "temporarily_unavailable", message: "Please retry later.", requestId },
        }),
      };
    }
    const response = await service.handle(request);
    return {
      statusCode: response.status,
      headers: response.headers,
      body: JSON.stringify(response.body),
    };
  };
}

async function startService(env: Record<string, string | undefined>): Promise<ApiService> {
  if (!env.DATABASE_URL) throw new AwsConfigError("DATABASE_URL", "DATABASE_URL is not set");
  const edge = resolveEdge(env);
  if (edge.status !== "ready") {
    throw new AwsConfigError("INTEGRATIONS_EDGE_DRIVER", "The edge settings are not valid");
  }
  await loadDatabasePassword(env);
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-external-api",
    idle_in_transaction_session_timeout: 15_000,
    // Longer than every time limit inside PostgreSQL: only for a network that stopped answering.
    query_timeout: 12_000,
  });
  pool.on("error", () => {}); // a dropped idle connection must not crash the container
  return createApiService({
    store: createPgApiStore(pool as unknown as ApiPool),
    edge: edge.settings.edge,
    limits: edge.settings.limits,
  });
}

let shared: Promise<ApiService> | undefined;
/** One service per container. A failed start is tried again on the next request. */
export const handler = createApiHandler(
  () =>
    (shared ??= startService(process.env).catch((error: unknown) => {
      shared = undefined;
      throw error;
    })),
);
