import "server-only";
import { verifyAccessToken, type AccessTokenStatus } from "@/server/auth/cognito-user";
import type { StreamTimings } from "./cohort-stream";
import { convexHttpCaller, getConvexConfig, getSubscriptionClient } from "./convex";
import { convexSnapshotSource, type SnapshotSource } from "./snapshot-source";
import { convexTokenRegistry, type TokenRegistry } from "./viewer-tokens";

/**
 * What the progress stream route needs from the outside world (Stage 8.9). One place, so tests
 * can replace Convex and Cognito with fakes. null = live progress not configured.
 */
export interface StreamEnvironment {
  source: SnapshotSource;
  tokens: TokenRegistry;
  verifyAccessToken: (accessToken: string) => Promise<AccessTokenStatus>;
  timings?: Partial<StreamTimings>;
  limits: { perUser: number; perProcess: number };
}

export const STREAM_LIMITS = { perUser: 3, perProcess: 100 };

export function getStreamEnvironment(): StreamEnvironment | null {
  const config = getConvexConfig();
  if (!config) return null;
  return {
    source: convexSnapshotSource(getSubscriptionClient(config.url)),
    tokens: convexTokenRegistry(convexHttpCaller(config.url), config.secret),
    verifyAccessToken,
    limits: STREAM_LIMITS,
  };
}

// ---------------------------------------------------------------- stream slots (per process)
const perUser = new Map<string, number>();
let total = 0;

/** Reserves a stream slot; returns a release function (idempotent), or null when full. */
export function acquireStreamSlot(
  userId: string,
  limits: { perUser: number; perProcess: number },
): (() => void) | null {
  const mine = perUser.get(userId) ?? 0;
  if (mine >= limits.perUser || total >= limits.perProcess) return null;
  perUser.set(userId, mine + 1);
  total++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    total--;
    const left = (perUser.get(userId) ?? 1) - 1;
    if (left > 0) perUser.set(userId, left);
    else perUser.delete(userId);
  };
}

/** For tests: how many slots are in use. */
export function openStreamCount(userId?: string): number {
  return userId ? (perUser.get(userId) ?? 0) : total;
}
