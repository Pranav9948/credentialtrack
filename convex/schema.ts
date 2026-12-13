import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * Convex data model (Stage 8.8). Convex holds ONLY derived, anonymous progress snapshots and
 * hashed viewer tokens. PostgreSQL stays the source of truth for every training and credential
 * record; Convex never calculates progress, decides eligibility or issues certificates.
 *
 * The snapshot fields match src/server/realtime/snapshot.ts (ProgressSnapshot) exactly. Convex
 * validators reject any field not listed here, so names, e-mails, notes or user ids can never be
 * stored by mistake.
 */

export const enrollmentStatus = v.union(
  v.literal("active"),
  v.literal("completed"),
  v.literal("withdrawn"),
);

export const snapshotSummary = v.object({
  activeLearners: v.number(),
  completedLearners: v.number(),
  withdrawnLearners: v.number(),
  requirementsConfigured: v.boolean(),
  averagePercent: v.union(v.number(), v.null()),
  allRequirementsMet: v.union(v.number(), v.null()),
  // Training hours were removed (drizzle/0043): never sent any more; optional only so that
  // snapshots stored before the change still match the schema.
  approvedMinutes: v.optional(v.number()),
  pendingMinutes: v.optional(v.number()),
});

export const snapshotLearner = v.object({
  enrollmentId: v.string(),
  status: enrollmentStatus,
  percent: v.union(v.number(), v.null()),
  complete: v.boolean(),
  metCount: v.number(),
  totalCount: v.number(),
  // Training hours were removed (drizzle/0043): never sent any more; optional only so that
  // snapshots stored before the change still match the schema.
  approvedMinutes: v.optional(v.number()),
  pendingMinutes: v.optional(v.number()),
});

/** One cohort's snapshot (the Stage 8.7 ProgressSnapshot). */
export const snapshotFields = {
  orgId: v.string(),
  cohortId: v.string(),
  revision: v.number(),
  computedAt: v.string(),
  summary: snapshotSummary,
  learners: v.array(snapshotLearner),
};

export default defineSchema({
  cohortProgress: defineTable(snapshotFields).index("by_cohort", ["orgId", "cohortId"]),
  /** Hash of a server-held viewer token, bound to ONE organization and cohort, <= 15 minutes. */
  viewerTokens: defineTable({
    tokenHash: v.string(),
    orgId: v.string(),
    cohortId: v.string(),
    expiresAt: v.number(),
  })
    .index("by_hash", ["tokenHash"])
    .index("by_expiry", ["expiresAt"]),
});
