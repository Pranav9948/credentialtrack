import "server-only";
import { convexHttpCaller, getConvexConfig } from "./convex";
import { ConvexTransport } from "./convex-transport";
import type { ProgressSnapshot } from "./snapshot";

/**
 * Where progress snapshots are sent (Stage 8.7; Convex transport added in Stage 8.9). Not
 * configured -> nothing is published.
 *
 * Contract for every transport (and for the Convex store later): keep a snapshot only if its
 * revision is HIGHER than the stored one for that cohort; equal or lower -> "stale" (ignored).
 * So duplicates are harmless and an older snapshot can never replace a newer one.
 */
export type PublishResult = "stored" | "stale";

export interface SnapshotTransport {
  readonly name: string;
  publish(snapshot: ProgressSnapshot, signal: AbortSignal): Promise<PublishResult>;
}

/** undefined = not decided yet (build from the environment on first use). */
let configured: SnapshotTransport | null | undefined;

/**
 * The configured transport, or null (not configured: publishing does nothing). Stage 8.9: on
 * first use, the Convex transport is created automatically when the server-only variables
 * CONVEX_URL and CONVEX_SYNC_SECRET are set; otherwise publishing stays off.
 */
export function getSnapshotTransport(): SnapshotTransport | null {
  if (configured === undefined) {
    const config = getConvexConfig();
    configured = config ? new ConvexTransport(convexHttpCaller(config.url), config.secret) : null;
  }
  return configured;
}

/** Tests choose the transport explicitly; null turns publishing off. */
export function setSnapshotTransport(transport: SnapshotTransport | null): void {
  configured = transport;
}

/**
 * In-memory transport for tests: applies the revision rule, records every attempt, and can be
 * told to fail or to hang (to test time limits).
 */
export class FakeTransport implements SnapshotTransport {
  readonly name = "fake";
  readonly store = new Map<string, ProgressSnapshot>();
  readonly attempts: { cohortId: string; revision: number; result: PublishResult | "error" }[] = [];
  /** Next N publishes throw. */
  failNext = 0;
  /** Every publish waits this long (honouring the abort signal). */
  delayMs = 0;

  async publish(snapshot: ProgressSnapshot, signal: AbortSignal): Promise<PublishResult> {
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
    }
    if (this.failNext > 0) {
      this.failNext--;
      this.attempts.push({
        cohortId: snapshot.cohortId,
        revision: snapshot.revision,
        result: "error",
      });
      throw new Error("fake transport failure");
    }
    const current = this.store.get(snapshot.cohortId);
    const result: PublishResult =
      current && current.revision >= snapshot.revision ? "stale" : "stored";
    if (result === "stored") this.store.set(snapshot.cohortId, snapshot);
    this.attempts.push({ cohortId: snapshot.cohortId, revision: snapshot.revision, result });
    return result;
  }
}
