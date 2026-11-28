import "server-only";
import { headers } from "next/headers";
import type { Logger } from "pino";
import { cache } from "react";
import { logger } from "./logger";
import { requestIdFrom } from "./request-id";

/**
 * Request-scoped loggers (Stage 6.1).
 *
 * - The request ID is created at the edge: proxy.ts for protected pages and their Server
 *   Actions (forwarded in the `x-request-id` request header), and directly in route
 *   handlers (/auth/*, and the /api/v1 wrapper in Step 6.2).
 * - Every line from these loggers carries `requestId`.
 */
export { REQUEST_ID_HEADER, requestIdFrom } from "./request-id";

/** Logger for a known request ID (route handlers, proxy). */
export function loggerFor(requestId: string, bindings: Record<string, unknown> = {}): Logger {
  return logger.child({ requestId, ...bindings });
}

const currentRequestId = cache(async (): Promise<string> => {
  try {
    return requestIdFrom(await headers());
  } catch {
    // Outside a request (e.g. background work, unit tests): still log, with a fresh ID.
    return requestIdFrom({ get: () => null });
  }
});

/** Logger for the current request in Server Components and Server Actions. */
export async function requestLogger(bindings: Record<string, unknown> = {}): Promise<Logger> {
  return loggerFor(await currentRequestId(), bindings);
}
