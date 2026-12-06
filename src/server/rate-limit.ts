import "server-only";

/**
 * A sliding-window rate limiter in the memory of this server process (Stage 11.7) - the same
 * design as the upload limit (src/server/training/upload-limits.ts) and the live-progress stream
 * limits, made reusable. No external service.
 *
 * Limitations (by design - no Redis or other shared store):
 *   - per PROCESS: with N app instances a client can make up to N x max requests per window
 *   - reset when an instance restarts or is replaced (deployments, scaling)
 * It only limits bursts. What must hold everywhere (who may see what) is enforced by PostgreSQL.
 */
export interface RateLimit {
  max: number;
  windowMs: number;
}

export interface RateLimiter {
  /** Records one request for `key`; false if the limit is reached (nothing recorded). */
  take(key: string, now?: number): boolean;
  /** Tests: forget everything. */
  reset(): void;
}

/** Above this many tracked keys, keys with nothing recent are forgotten. */
const MAX_TRACKED_KEYS = 10_000;

export function createRateLimiter(limit: RateLimit): RateLimiter {
  const recent = new Map<string, number[]>();
  return {
    take(key, now = Date.now()) {
      const since = now - limit.windowMs;
      const times = (recent.get(key) ?? []).filter((t) => t > since);
      if (times.length >= limit.max) {
        recent.set(key, times);
        return false;
      }
      times.push(now);
      recent.set(key, times);
      if (recent.size > MAX_TRACKED_KEYS) {
        for (const [k, list] of recent) if (!list.some((t) => t > since)) recent.delete(k);
      }
      return true;
    },
    reset() {
      recent.clear();
    },
  };
}

/**
 * The client's address for rate limiting, from the request headers. Behind the AWS load balancer
 * the LAST X-Forwarded-For entry is the one the load balancer added (the address it saw); earlier
 * entries are whatever the client sent and are ignored. Without the header (local development)
 * every client shares one bucket ("unknown"). Never logged.
 */
export function clientAddress(headers: { get(name: string): string | null }): string {
  const forwarded = headers.get("x-forwarded-for");
  const last = forwarded?.split(",").at(-1)?.trim() ?? "";
  return /^[0-9A-Fa-f.:]{2,45}$/.test(last) ? last.toLowerCase() : "unknown";
}
