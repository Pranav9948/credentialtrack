import "server-only";

/**
 * Per-user upload rate limit (Stage 9.4). Same pattern as the live-progress stream limits
 * (src/server/realtime/stream-deps.ts): in the memory of this server process, no external
 * service. Counts the actions that reserve storage or hand out an upload form: creating a
 * material, replacing one and starting an upload.
 *
 * Limitations (by design - no Redis or other shared store):
 *   - per PROCESS: with N app instances (ECS tasks) a user can make up to N x 30 such requests
 *     per 10 minutes, depending on how the load balancer spreads them
 *   - reset when an instance restarts or is replaced (deployments, scaling)
 *   - attempts count even if they then fail (e.g. a bad course id), which errs on the safe side
 * It only limits bursts. What must hold everywhere is enforced by PostgreSQL: the storage quota
 * (under a lock), the reserved size per material, and one reservation per repeated request.
 */
export const UPLOAD_RATE_LIMIT = { max: 30, windowMs: 10 * 60_000 };

const recent = new Map<string, number[]>();

/** Records one upload action for the user; false if the limit is reached (nothing recorded). */
export function takeUploadSlot(
  userId: string,
  now = Date.now(),
  limit: { max: number; windowMs: number } = UPLOAD_RATE_LIMIT,
): boolean {
  const since = now - limit.windowMs;
  const times = (recent.get(userId) ?? []).filter((t) => t > since);
  if (times.length >= limit.max) {
    recent.set(userId, times);
    return false;
  }
  times.push(now);
  recent.set(userId, times);
  // Keep the map small: forget users with nothing recent.
  if (recent.size > 10_000) {
    for (const [user, list] of recent) if (!list.some((t) => t > since)) recent.delete(user);
  }
  return true;
}

/** Tests: forget all recorded actions. */
export function resetUploadLimits(): void {
  recent.clear();
}
