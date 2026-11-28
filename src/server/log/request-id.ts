import { randomUUID } from "node:crypto";

/**
 * Request IDs (Stage 6.1): one ID per request, on every log line for that request.
 * Pure helpers (no Next.js request APIs), so proxy.ts and route handlers can use them.
 */
export const REQUEST_ID_HEADER = "x-request-id";

// Accept an incoming ID only in a safe format (e.g. from a load balancer later).
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** A safe incoming request ID, or a new one. */
export function requestIdFrom(source: { get(name: string): string | null }): string {
  const incoming = source.get(REQUEST_ID_HEADER);
  return incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
}
