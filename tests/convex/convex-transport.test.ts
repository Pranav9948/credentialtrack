// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../../convex/schema";
import type { ConvexCaller } from "@/server/realtime/convex";
import { ConvexTransport } from "@/server/realtime/convex-transport";
import type { ProgressSnapshot } from "@/server/realtime/snapshot";
import { convexTokenRegistry } from "@/server/realtime/viewer-tokens";

/**
 * Stage 8.9: the Next.js side of Convex (publishing transport + viewer-token registry) against
 * the real Convex functions, in memory with convex-test - no Convex server, account or network.
 */
const modules = {
  ...import.meta.glob("../../convex/**/*.ts"),
  "../../convex/_generated/marker.ts": async () => ({}),
};
const getSnapshot = makeFunctionReference<"query">("progress:getSnapshot");

const SECRET = "s".repeat(48);
const ORG = "org-a";
const COHORT = "cohort-1";

const snapshot = (revision: number): ProgressSnapshot => ({
  orgId: ORG,
  cohortId: COHORT,
  revision,
  computedAt: "2026-12-01T10:00:00.000Z",
  summary: {
    activeLearners: 1,
    completedLearners: 0,
    withdrawnLearners: 0,
    requirementsConfigured: true,
    averagePercent: 50,
    allRequirementsMet: 0,
    approvedMinutes: 300,
    pendingMinutes: 60,
  },
  learners: [
    {
      enrollmentId: "e1",
      status: "active",
      percent: 50,
      complete: false,
      metCount: 1,
      totalCount: 2,
      approvedMinutes: 300,
      pendingMinutes: 60,
    },
  ],
});

/** The same calls ConvexHttpClient would make, routed into convex-test. */
function callerFor(t: ReturnType<typeof convexTest>): ConvexCaller & { names: string[] } {
  const names: string[] = [];
  return {
    names,
    mutation: (name, args) => {
      names.push(name);
      return t.mutation(makeFunctionReference<"mutation">(name), args);
    },
  };
}

async function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return { token, hash };
}

beforeEach(() => {
  vi.stubEnv("CONVEX_SYNC_SECRET", SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("ConvexTransport", () => {
  it("publishes through progress:upsertSnapshot: stored, then stale for equal/older revisions", async () => {
    const t = convexTest(schema, modules);
    const caller = callerFor(t);
    const transport = new ConvexTransport(caller, SECRET);
    const signal = new AbortController().signal;
    expect(transport.name).toBe("convex");
    expect(await transport.publish(snapshot(2), signal)).toBe("stored");
    expect(await transport.publish(snapshot(2), signal)).toBe("stale");
    expect(await transport.publish(snapshot(1), signal)).toBe("stale");
    expect(await transport.publish(snapshot(3), signal)).toBe("stored");
    expect(caller.names).toEqual(Array(4).fill("progress:upsertSnapshot"));
    const stored = await t.run((ctx) => ctx.db.query("cohortProgress").collect());
    expect(stored.map((s) => s.revision)).toEqual([3]);
  });

  it("a wrong secret is refused by Convex (the publish fails, nothing stored)", async () => {
    const t = convexTest(schema, modules);
    const transport = new ConvexTransport(callerFor(t), "w".repeat(48));
    await expect(transport.publish(snapshot(1), new AbortController().signal)).rejects.toThrow();
    expect(await t.run((ctx) => ctx.db.query("cohortProgress").collect())).toEqual([]);
  });

  it("stops waiting when aborted (the publisher's time limit)", async () => {
    const hanging: ConvexCaller = { mutation: () => new Promise(() => undefined) };
    const controller = new AbortController();
    const pending = new ConvexTransport(hanging, SECRET).publish(snapshot(1), controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    const already = new AbortController();
    already.abort();
    await expect(
      new ConvexTransport(hanging, SECRET).publish(snapshot(1), already.signal),
    ).rejects.toThrow("aborted");
  });

  it("an unexpected answer is an error, never treated as success", async () => {
    const odd: ConvexCaller = { mutation: async () => "ok" };
    await expect(
      new ConvexTransport(odd, SECRET).publish(snapshot(1), new AbortController().signal),
    ).rejects.toThrow("Unexpected Convex answer");
  });
});

describe("convexTokenRegistry", () => {
  it("issue -> the token reads its cohort; revoke -> it reads nothing", async () => {
    const t = convexTest(schema, modules);
    const registry = convexTokenRegistry(callerFor(t), SECRET);
    await new ConvexTransport(callerFor(t), SECRET).publish(
      snapshot(4),
      new AbortController().signal,
    );
    const { token, hash } = await newToken();
    const args = { orgId: ORG, cohortId: COHORT, token };

    expect(await t.query(getSnapshot, args)).toBeNull(); // not registered yet
    await registry.issue(hash, ORG, COHORT, Date.now() + 15 * 60_000);
    expect((await t.query(getSnapshot, args))?.revision).toBe(4);
    // Bound to its cohort: no other cohort with the same token.
    expect(await t.query(getSnapshot, { ...args, cohortId: "cohort-2" })).toBeNull();

    await registry.revoke(hash);
    expect(await t.query(getSnapshot, args)).toBeNull();
    // Only the hash was stored, never the token.
    const rows = await t.run((ctx) => ctx.db.query("viewerTokens").collect());
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("a wrong secret cannot register a token", async () => {
    const t = convexTest(schema, modules);
    const registry = convexTokenRegistry(callerFor(t), "w".repeat(48));
    const { hash } = await newToken();
    await expect(registry.issue(hash, ORG, COHORT, Date.now() + 60_000)).rejects.toThrow();
    expect(await t.run((ctx) => ctx.db.query("viewerTokens").collect())).toEqual([]);
  });
});
