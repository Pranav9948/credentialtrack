import { v } from "convex/values";
import { internalMutation, mutation } from "./lib/functions";
import { MAX_TOKEN_LIFETIME_MS, isWellFormedHash, requireServer } from "./lib/security";

/**
 * Viewer tokens (Stage 8.8, Option B). Our Next.js server creates a random token after it has
 * checked the viewer's staff permission, registers only its SHA-256 HASH here (server secret
 * required), and uses the token itself for its own read of that one cohort. The token never
 * reaches the browser.
 */

/** Registers a token hash for ONE organization and cohort, valid at most 15 minutes. */
export const issueViewerToken = mutation({
  args: {
    secret: v.string(),
    tokenHash: v.string(),
    orgId: v.string(),
    cohortId: v.string(),
    expiresAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { secret, tokenHash, orgId, cohortId, expiresAt }) => {
    requireServer(secret);
    const now = Date.now();
    if (!isWellFormedHash(tokenHash)) throw new Error("Invalid token hash");
    if (!orgId || !cohortId) throw new Error("Invalid scope");
    if (expiresAt <= now || expiresAt > now + MAX_TOKEN_LIFETIME_MS) {
      throw new Error("Invalid expiry");
    }
    const existing = await ctx.db
      .query("viewerTokens")
      .withIndex("by_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    if (existing) throw new Error("Token already registered");
    await ctx.db.insert("viewerTokens", { tokenHash, orgId, cohortId, expiresAt });
    return null;
  },
});

/** Ends a token early (e.g. the viewer's stream closed or lost permission). */
export const revokeViewerToken = mutation({
  args: { secret: v.string(), tokenHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { secret, tokenHash }) => {
    requireServer(secret);
    const existing = await ctx.db
      .query("viewerTokens")
      .withIndex("by_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    if (existing) await ctx.db.delete(existing._id);
    return null;
  },
});

/**
 * Deletes expired tokens (cron, every minute). Deleting makes open reads re-check, so access ends
 * on time even when the cohort's data does not change.
 */
export const purgeExpiredTokens = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const expired = await ctx.db
      .query("viewerTokens")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", Date.now()))
      .take(500);
    for (const token of expired) await ctx.db.delete(token._id);
    return expired.length;
  },
});
