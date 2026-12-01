import "server-only";
import type { ConvexCaller } from "./convex";
import type { ProgressSnapshot } from "./snapshot";
import type { PublishResult, SnapshotTransport } from "./transport";

/**
 * The real transport (Stage 8.9): sends a snapshot to Convex's progress:upsertSnapshot with the
 * server secret. Same contract as FakeTransport - Convex keeps only a HIGHER revision and answers
 * "stored" or "stale". The publisher applies the time limit; an abort stops waiting here.
 */
export class ConvexTransport implements SnapshotTransport {
  readonly name = "convex";

  constructor(
    private readonly caller: ConvexCaller,
    private readonly secret: string,
  ) {}

  async publish(snapshot: ProgressSnapshot, signal: AbortSignal): Promise<PublishResult> {
    const call = this.caller.mutation("progress:upsertSnapshot", {
      secret: this.secret,
      snapshot,
    });
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error("aborted"));
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const result = await Promise.race([call, aborted]);
    if (result !== "stored" && result !== "stale") throw new Error("Unexpected Convex answer");
    return result;
  }
}
