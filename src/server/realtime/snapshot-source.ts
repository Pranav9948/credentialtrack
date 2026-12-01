import "server-only";
import type { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import type { ProgressSnapshot } from "./snapshot";

/**
 * Where a stream gets live snapshots from (Stage 8.9): a server-side subscription. The real one
 * uses the shared Convex WebSocket client; tests use a fake. `null` means "no snapshot for this
 * token" (none yet, or the token expired / was revoked).
 */
export interface SnapshotSource {
  subscribe(
    args: { orgId: string; cohortId: string; token: string },
    onSnapshot: (snapshot: ProgressSnapshot | null) => void,
    onError: (error: Error) => void,
  ): () => void;
  /** Is the connection to the store up right now? */
  isConnected(): boolean;
}

const getSnapshot = makeFunctionReference<
  "query",
  Record<string, unknown>,
  ProgressSnapshot | null
>("progress:getSnapshot");

export function convexSnapshotSource(client: ConvexClient): SnapshotSource {
  return {
    subscribe: (args, onSnapshot, onError) => {
      const unsubscribe = client.onUpdate(getSnapshot, args, (s) => onSnapshot(s ?? null), onError);
      return () => unsubscribe();
    },
    isConnected: () => client.connectionState().isWebSocketConnected,
  };
}
