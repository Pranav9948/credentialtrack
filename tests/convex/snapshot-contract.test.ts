import { v, type Infer } from "convex/values";
import { describe, expect, it } from "vitest";
import { snapshotFields } from "../../convex/schema";
import type { ProgressSnapshot } from "@/server/realtime/snapshot";

/**
 * Stage 8.8: the Convex snapshot validator and the Stage 8.7 ProgressSnapshot must describe the
 * SAME object, so the real Convex transport (Stage 8.9) can send snapshots unchanged. Checked by
 * the TypeScript compiler (tsc / this file's types) in BOTH directions.
 */
const convexSnapshot = v.object(snapshotFields);
type ConvexSnapshot = Infer<typeof convexSnapshot>;

type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameShape: Exactly<ConvexSnapshot, ProgressSnapshot> = true;

describe("snapshot contract", () => {
  it("Convex's validator and the publisher's ProgressSnapshot are the same shape", () => {
    expect(sameShape).toBe(true);
    expect(convexSnapshot.kind).toBe("object");
    // The approved top-level fields, nothing more.
    expect(Object.keys(snapshotFields).sort()).toEqual(
      ["cohortId", "computedAt", "learners", "orgId", "revision", "summary"].sort(),
    );
  });
});
