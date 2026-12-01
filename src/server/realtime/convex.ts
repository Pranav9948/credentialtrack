import "server-only";
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";

/**
 * Server-only access to Convex (Stage 8.9, Option B: browsers never talk to Convex).
 *
 * Configured ONLY by server environment variables (no NEXT_PUBLIC_):
 *   CONVEX_URL          the Convex deployment URL
 *   CONVEX_SYNC_SECRET  shared secret for writes / token registration (>= 32 characters)
 * Missing or invalid -> null: live progress is simply off. Never logs the secret.
 */
export interface ConvexConfig {
  url: string;
  secret: string;
}

export function getConvexConfig(env: NodeJS.ProcessEnv = process.env): ConvexConfig | null {
  const url = env.CONVEX_URL?.trim();
  const secret = env.CONVEX_SYNC_SECRET ?? "";
  if (!url || !/^https?:\/\//.test(url) || secret.length < 32) return null;
  return { url, secret };
}

/** The one thing the transport and token registry need: "call this Convex mutation". */
export interface ConvexCaller {
  mutation(name: string, args: Record<string, unknown>): Promise<unknown>;
}

export function convexHttpCaller(url: string): ConvexCaller {
  const client = new ConvexHttpClient(url);
  return {
    mutation: (name, args) => client.mutation(makeFunctionReference<"mutation">(name), args),
  };
}

let subscriptionClient: { url: string; client: ConvexClient } | null = null;

/** One shared WebSocket client per server process, for the per-stream subscriptions. */
export function getSubscriptionClient(url: string): ConvexClient {
  if (subscriptionClient?.url !== url) {
    void subscriptionClient?.client.close();
    subscriptionClient = { url, client: new ConvexClient(url) };
  }
  return subscriptionClient.client;
}
