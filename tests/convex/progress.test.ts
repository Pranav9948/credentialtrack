// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../../convex/schema";

/**
 * Stage 8.8: the Convex functions, run in memory with convex-test (no Convex server, account or
 * network). Convex only stores and serves anonymous snapshots and hashed viewer tokens.
 */

// convex-test finds the convex/ folder through a "_generated" path; the project builds its typed
// functions without code generation (convex/lib/functions.ts), so the test supplies the marker.
const modules = {
  ...import.meta.glob("../../convex/**/*.ts"),
  "../../convex/_generated/marker.ts": async () => ({}),
};

const upsertSnapshot = makeFunctionReference<"mutation">("progress:upsertSnapshot");
const getSnapshot = makeFunctionReference<"query">("progress:getSnapshot");
const issueViewerToken = makeFunctionReference<"mutation">("tokens:issueViewerToken");
const revokeViewerToken = makeFunctionReference<"mutation">("tokens:revokeViewerToken");
const purgeExpiredTokens = makeFunctionReference<"mutation">("tokens:purgeExpiredTokens");

const SECRET = "s".repeat(48);
const ORG = "org-a";
const COHORT = "cohort-1";

const snapshot = (revision: number, overrides: Record<string, unknown> = {}) => ({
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
  ...overrides,
});

/** A 32-byte base64url token, as the Next.js server will create, and its SHA-256 hash. */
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
  vi.useRealTimers();
});

describe("upsertSnapshot (server secret required; newer revision only)", () => {
  it("stores, then keeps only HIGHER revisions (older and duplicates are stale)", async () => {
    const t = convexTest(schema, modules);
    expect(await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(5) })).toBe(
      "stored",
    );
    expect(await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(3) })).toBe(
      "stale",
    );
    expect(await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(5) })).toBe(
      "stale",
    );
    expect(await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(6) })).toBe(
      "stored",
    );
    const stored = await t.run((ctx) => ctx.db.query("cohortProgress").collect());
    expect(stored).toHaveLength(1);
    expect(stored[0].revision).toBe(6);
  });

  it("out-of-order arrival: the highest revision always wins", async () => {
    const t = convexTest(schema, modules);
    for (const r of [9, 4, 12, 7]) {
      await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(r) });
    }
    const [doc] = await t.run((ctx) => ctx.db.query("cohortProgress").collect());
    expect(doc.revision).toBe(12);
  });

  it("each cohort is kept separately", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(9) });
    expect(
      await t.mutation(upsertSnapshot, {
        secret: SECRET,
        snapshot: snapshot(1, { cohortId: "cohort-2" }),
      }),
    ).toBe("stored");
    expect(await t.run((ctx) => ctx.db.query("cohortProgress").collect())).toHaveLength(2);
  });

  it("refuses a wrong, missing or too short secret - and fails closed when none is configured", async () => {
    const t = convexTest(schema, modules);
    await expect(
      t.mutation(upsertSnapshot, { secret: "wrong", snapshot: snapshot(1) }),
    ).rejects.toThrow("Not authorized");
    await expect(t.mutation(upsertSnapshot, { secret: "", snapshot: snapshot(1) })).rejects.toThrow(
      "Not authorized",
    );
    vi.stubEnv("CONVEX_SYNC_SECRET", "short");
    await expect(
      t.mutation(upsertSnapshot, { secret: "short", snapshot: snapshot(1) }),
    ).rejects.toThrow("Not authorized");
    vi.stubEnv("CONVEX_SYNC_SECRET", "");
    await expect(t.mutation(upsertSnapshot, { secret: "", snapshot: snapshot(1) })).rejects.toThrow(
      "Not authorized",
    );
    expect(await t.run((ctx) => ctx.db.query("cohortProgress").collect())).toEqual([]);
  });

  it("rejects any field outside the approved snapshot (no names, e-mails, notes, user ids)", async () => {
    const t = convexTest(schema, modules);
    const withName = snapshot(1);
    (withName.learners[0] as Record<string, unknown>).name = "Alice";
    await expect(
      t.mutation(upsertSnapshot, { secret: SECRET, snapshot: withName }),
    ).rejects.toThrow();
    await expect(
      t.mutation(upsertSnapshot, {
        secret: SECRET,
        snapshot: snapshot(1, { learnerEmails: ["a@x"] }),
      }),
    ).rejects.toThrow();
    const withUser = snapshot(1);
    (withUser.learners[0] as Record<string, unknown>).userId = "u1";
    await expect(
      t.mutation(upsertSnapshot, { secret: SECRET, snapshot: withUser }),
    ).rejects.toThrow();
    await expect(
      t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(1.5) }),
    ).rejects.toThrow("Invalid revision");
    expect(await t.run((ctx) => ctx.db.query("cohortProgress").collect())).toEqual([]);
  });
});

describe("viewer tokens and getSnapshot (one organization + cohort, <= 15 minutes)", () => {
  const issue = async (
    t: ReturnType<typeof convexTest>,
    hash: string,
    scope: { orgId?: string; cohortId?: string; ttlMs?: number } = {},
  ) =>
    t.mutation(issueViewerToken, {
      secret: SECRET,
      tokenHash: hash,
      orgId: scope.orgId ?? ORG,
      cohortId: scope.cohortId ?? COHORT,
      expiresAt: Date.now() + (scope.ttlMs ?? 10 * 60 * 1000),
    });

  it("a valid token reads exactly its cohort's snapshot (without Convex internals)", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(3) });
    const { token, hash } = await newToken();
    await issue(t, hash);
    const result = await t.query(getSnapshot, { orgId: ORG, cohortId: COHORT, token });
    expect(result).toEqual(snapshot(3));
  });

  it("only the token's HASH is stored, never the token", async () => {
    const t = convexTest(schema, modules);
    const { token, hash } = await newToken();
    await issue(t, hash);
    const rows = await t.run((ctx) => ctx.db.query("viewerTokens").collect());
    expect(rows.map((r) => r.tokenHash)).toEqual([hash]);
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("another cohort or organization, an unknown, malformed or missing token: null", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(3) });
    await t.mutation(upsertSnapshot, {
      secret: SECRET,
      snapshot: snapshot(4, { cohortId: "cohort-2" }),
    });
    const { token, hash } = await newToken();
    await issue(t, hash); // for ORG / COHORT only
    expect(await t.query(getSnapshot, { orgId: ORG, cohortId: "cohort-2", token })).toBeNull();
    expect(await t.query(getSnapshot, { orgId: "org-b", cohortId: COHORT, token })).toBeNull();
    const unknown = await newToken();
    expect(
      await t.query(getSnapshot, { orgId: ORG, cohortId: COHORT, token: unknown.token }),
    ).toBeNull();
    expect(
      await t.query(getSnapshot, { orgId: ORG, cohortId: COHORT, token: "not-a-token" }),
    ).toBeNull();
    expect(await t.query(getSnapshot, { orgId: ORG, cohortId: COHORT, token: "" })).toBeNull();
    // The hash itself is not a token.
    expect(await t.query(getSnapshot, { orgId: ORG, cohortId: COHORT, token: hash })).toBeNull();
  });

  it("an expired token reads nothing, and the cron purge removes it", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(3) });
    const { token, hash } = await newToken();
    await issue(t, hash, { ttlMs: 60_000 });
    expect(await t.query(getSnapshot, { orgId: ORG, cohortId: COHORT, token })).not.toBeNull();
    vi.advanceTimersByTime(61_000);
    expect(await t.query(getSnapshot, { orgId: ORG, cohortId: COHORT, token })).toBeNull();
    expect(await t.mutation(purgeExpiredTokens, {})).toBe(1);
    expect(await t.run((ctx) => ctx.db.query("viewerTokens").collect())).toEqual([]);
  });

  it("issuing requires the server secret, a well-formed hash, a scope and an expiry <= 15 minutes", async () => {
    const t = convexTest(schema, modules);
    const { hash } = await newToken();
    const base = { tokenHash: hash, orgId: ORG, cohortId: COHORT, expiresAt: Date.now() + 60_000 };
    await expect(t.mutation(issueViewerToken, { ...base, secret: "wrong" })).rejects.toThrow(
      "Not authorized",
    );
    await expect(
      t.mutation(issueViewerToken, { ...base, secret: SECRET, tokenHash: "abc" }),
    ).rejects.toThrow("Invalid token hash");
    await expect(
      t.mutation(issueViewerToken, { ...base, secret: SECRET, cohortId: "" }),
    ).rejects.toThrow("Invalid scope");
    await expect(
      t.mutation(issueViewerToken, {
        ...base,
        secret: SECRET,
        expiresAt: Date.now() + 16 * 60_000,
      }),
    ).rejects.toThrow("Invalid expiry");
    await expect(
      t.mutation(issueViewerToken, { ...base, secret: SECRET, expiresAt: Date.now() - 1 }),
    ).rejects.toThrow("Invalid expiry");
    await t.mutation(issueViewerToken, { ...base, secret: SECRET });
    await expect(t.mutation(issueViewerToken, { ...base, secret: SECRET })).rejects.toThrow(
      "Token already registered",
    );
  });

  it("revoking ends access at once (server secret required)", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(upsertSnapshot, { secret: SECRET, snapshot: snapshot(3) });
    const { token, hash } = await newToken();
    await issue(t, hash);
    await expect(
      t.mutation(revokeViewerToken, { secret: "wrong", tokenHash: hash }),
    ).rejects.toThrow("Not authorized");
    await t.mutation(revokeViewerToken, { secret: SECRET, tokenHash: hash });
    expect(await t.query(getSnapshot, { orgId: ORG, cohortId: COHORT, token })).toBeNull();
  });

  it("the purge only removes expired tokens", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const short = await newToken();
    const long = await newToken();
    await issue(t, short.hash, { ttlMs: 30_000 });
    await issue(t, long.hash, { ttlMs: 10 * 60_000 });
    vi.advanceTimersByTime(31_000);
    expect(await t.mutation(purgeExpiredTokens, {})).toBe(1);
    const left = await t.run((ctx) => ctx.db.query("viewerTokens").collect());
    expect(left.map((r) => r.tokenHash)).toEqual([long.hash]);
  });
});
