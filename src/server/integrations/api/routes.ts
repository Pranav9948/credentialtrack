import "server-only";
import type { IntegrationScope } from "@/server/db/schema";

/**
 * The external API's routes (Stage 13.7, design 4.1). The ONE table behind the authorizer (route
 * key -> scope), the API service and, from 13.8, the API Gateway routes. Explicit routes only:
 * there is no default route and no catch-all route.
 */
export interface ApiRoute {
  /** The scope this route needs; null: any one of our API scopes (GET /v1/me). */
  scope: IntegrationScope | null;
  /** Reads and writes have separate rate limits and outage rules (edge/policy.ts). */
  kind: "api_read" | "api_write";
}

export const API_ROUTES = {
  "GET /v1/me": { scope: null, kind: "api_read" },
  "GET /v1/events": { scope: "events.read", kind: "api_read" },
  "GET /v1/events/{eventId}": { scope: "events.read", kind: "api_read" },
  "POST /v1/events/{eventId}/replay": { scope: "events.replay", kind: "api_write" },
  "GET /v1/members": { scope: "members.read", kind: "api_read" },
  "GET /v1/enrollments": { scope: "enrollments.read", kind: "api_read" },
  "POST /v1/enrollments": { scope: "enrollments.write", kind: "api_write" },
  "GET /v1/certificates": { scope: "certificates.read", kind: "api_read" },
  "GET /v1/certificates/{certificateId}": { scope: "certificates.read", kind: "api_read" },
} as const satisfies Record<string, ApiRoute>;

export type ApiRouteKey = keyof typeof API_ROUTES;

export function isApiRouteKey(value: unknown): value is ApiRouteKey {
  return typeof value === "string" && Object.hasOwn(API_ROUTES, value);
}

/** Every scope some route needs. Other words in a token are ignored. */
export const API_SCOPES: ReadonlySet<string> = new Set(
  Object.values(API_ROUTES).flatMap((r) => (r.scope ? [r.scope] : [])),
);
