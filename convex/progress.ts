import { v } from "convex/values";
import { mutation, query } from "./lib/functions";
import { snapshotFields } from "./schema";
import { isWellFormedToken, requireServer, sha256Hex } from "./lib/security";

/**
 * Progress snapshots (Stage 8.8). Store and serve only - no calculation, no decisions.
 */

/**
 * Stores a snapshot sent by our server (server secret required). Keeps it only if its revision
 * is HIGHER than the stored one: an older or duplicate snapshot can never replace a newer one.
 * Returns "stored" or "stale" - the Stage 8.7 transport contract.
 */
export const upsertSnapshot = mutation({
  args: { secret: v.string(), snapshot: v.object(snapshotFields) },
  returns: v.union(v.literal("stored"), v.literal("stale")),
  handler: async (ctx, { secret, snapshot }) => {
    requireServer(secret);
    if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) {
      throw new Error("Invalid revision");
    }
    const current = await ctx.db
      .query("cohortProgress")
      .withIndex("by_cohort", (q) =>
        q.eq("orgId", snapshot.orgId).eq("cohortId", snapshot.cohortId),
      )
      .unique();
    if (current && current.revision >= snapshot.revision) return "stale";
    if (current) {
      await ctx.db.replace(current._id, snapshot);
    } else {
      await ctx.db.insert("cohortProgress", snapshot);
    }
    return "stored";
  },
});

/**
 * One cohort's snapshot for a valid viewer token (held by OUR server only - Option B). Returns
 * null for an unknown, expired or malformed token, or one issued for another organization or
 * cohort - indistinguishable from "no snapshot yet".
 */
export const getSnapshot = query({
  args: { orgId: v.string(), cohortId: v.string(), token: v.string() },
  handler: async (ctx, { orgId, cohortId, token }) => {
    if (!isWellFormedToken(token)) return null;
    const tokenHash = await sha256Hex(token);
    const grant = await ctx.db
      .query("viewerTokens")
      .withIndex("by_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    if (!grant || grant.orgId !== orgId || grant.cohortId !== cohortId) return null;
    if (grant.expiresAt <= Date.now()) return null;
    const doc = await ctx.db
      .query("cohortProgress")
      .withIndex("by_cohort", (q) => q.eq("orgId", orgId).eq("cohortId", cohortId))
      .unique();
    if (!doc) return null;
    // Exactly the snapshot fields (no Convex internals).
    return {
      orgId: doc.orgId,
      cohortId: doc.cohortId,
      revision: doc.revision,
      computedAt: doc.computedAt,
      summary: doc.summary,
      learners: doc.learners,
    };
  },
});
