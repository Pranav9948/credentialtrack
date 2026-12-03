import { describe, expect, it } from "vitest";
import { buildLedger, type LedgerRow } from "@/server/training/ledger";
import { totalsOf } from "@/server/training/hours";

/**
 * Stage 10.6: the pure ledger builder - order, running total, category totals, and revoked
 * approvals as a SEPARATE list that never counts.
 */
const row = (over: Partial<LedgerRow> & Pick<LedgerRow, "id">): LedgerRow => ({
  activityDate: "2026-01-10",
  minutes: 60,
  category: "other",
  description: "x",
  status: "approved",
  reviewedAt: new Date("2026-01-11T10:00:00Z"),
  reviewerId: "r1",
  reviewerName: "Rev",
  revokedAt: null,
  revocationReason: null,
  revokerId: null,
  revokerName: null,
  ...over,
});
const revokedRow = (over: Partial<LedgerRow> & Pick<LedgerRow, "id">): LedgerRow =>
  row({
    status: "revoked",
    revokedAt: new Date("2026-01-20T09:00:00Z"),
    revocationReason: "Duplicate",
    revokerId: "k1",
    revokerName: "Coordinator",
    ...over,
  });
const byCat = (l: ReturnType<typeof buildLedger>) =>
  Object.fromEntries(l.totals.byCategory.map((c) => [c.category, c.approvedMinutes]));

describe("buildLedger", () => {
  it("the exact example: 60 classroom + 30 online approved, 45 practical revoked", () => {
    const l = buildLedger([
      row({ id: "c", activityDate: "2026-01-01", minutes: 60, category: "classroom" }),
      revokedRow({ id: "p", activityDate: "2026-01-02", minutes: 45, category: "practical" }),
      row({ id: "o", activityDate: "2026-01-03", minutes: 30, category: "online" }),
    ]);
    expect(l.totals.approvedMinutes).toBe(90);
    expect(byCat(l)).toEqual({
      classroom: 60,
      practical: 0,
      online: 30,
      supervised_placement: 0,
      other: 0,
    });
    // Revoked: its own list, 45 minutes, not counted anywhere.
    expect(l.revoked.map((e) => [e.id, e.minutes, e.category])).toEqual([["p", 45, "practical"]]);
    expect(l.totals.revokedMinutes).toBe(45);
    // The running total never includes the revoked 45.
    expect(l.entries.map((e) => [e.id, e.runningApprovedMinutes])).toEqual([
      ["c", 60],
      ["o", 90],
    ]);
    expect(l.entries.some((e) => e.id === "p")).toBe(false);
  });

  it("empty: no entries, nothing revoked, zero totals, all five categories listed", () => {
    const l = buildLedger([]);
    expect(l.entries).toEqual([]);
    expect(l.revoked).toEqual([]);
    expect(l.totals.approvedMinutes).toBe(0);
    expect(l.totals.revokedMinutes).toBe(0);
    expect(l.totals.byCategory).toEqual([
      { category: "classroom", approvedMinutes: 0 },
      { category: "practical", approvedMinutes: 0 },
      { category: "online", approvedMinutes: 0 },
      { category: "supervised_placement", approvedMinutes: 0 },
      { category: "other", approvedMinutes: 0 },
    ]);
  });

  it("orders by activity date, then approval time, then id (input order does not matter)", () => {
    const rows = [
      row({ id: "c", activityDate: "2026-01-12" }),
      row({ id: "b", activityDate: "2026-01-10", reviewedAt: new Date("2026-01-13T00:00:00Z") }),
      row({ id: "a2", activityDate: "2026-01-10" }),
      row({ id: "a1", activityDate: "2026-01-10" }),
      row({ id: "z", activityDate: "2026-01-02" }),
      revokedRow({ id: "r2", activityDate: "2026-01-11" }),
      revokedRow({ id: "r1", activityDate: "2026-01-11" }),
    ];
    const a = buildLedger(rows);
    expect(a.entries.map((e) => e.id)).toEqual(["z", "a1", "a2", "b", "c"]);
    expect(a.revoked.map((e) => e.id)).toEqual(["r1", "r2"]);
    const b = buildLedger([...rows].reverse());
    expect(b).toEqual(a);
  });

  it("running total: cumulative approved minutes; revoked rows never change it", () => {
    const l = buildLedger([
      row({ id: "1", activityDate: "2026-01-01", minutes: 30 }),
      revokedRow({ id: "2", activityDate: "2026-01-02", minutes: 500 }),
      row({ id: "3", activityDate: "2026-01-03", minutes: 45 }),
    ]);
    expect(l.entries.map((e) => [e.id, e.runningApprovedMinutes])).toEqual([
      ["1", 30],
      ["3", 75],
    ]);
    expect(l.totals).toMatchObject({ approvedMinutes: 75, revokedMinutes: 500 });
    expect(l.entries.at(-1)!.runningApprovedMinutes).toBe(l.totals.approvedMinutes);
  });

  it("revoked entries carry the revocation details and the original approval", () => {
    const l = buildLedger([revokedRow({ id: "x", minutes: 20, category: "online" })]);
    expect(l.revoked[0]).toEqual({
      id: "x",
      activityDate: "2026-01-10",
      minutes: 20,
      category: "online",
      description: "x",
      reviewedAt: new Date("2026-01-11T10:00:00Z"),
      reviewer: { id: "r1", name: "Rev" },
      revokedAt: new Date("2026-01-20T09:00:00Z"),
      revocationReason: "Duplicate",
      revoker: { id: "k1", name: "Coordinator" },
    });
    expect(l.entries).toEqual([]);
  });

  it("category totals: approved only, all five always present, summing to the approved total", () => {
    const l = buildLedger([
      row({ id: "1", category: "classroom", minutes: 60 }),
      row({ id: "2", category: "classroom", minutes: 30 }),
      row({ id: "3", category: "online", minutes: 15 }),
      revokedRow({ id: "4", category: "online", minutes: 999 }),
      row({ id: "5", category: "supervised_placement", minutes: 120 }),
    ]);
    expect(byCat(l)).toEqual({
      classroom: 90,
      practical: 0,
      online: 15,
      supervised_placement: 120,
      other: 0,
    });
    expect(l.totals.byCategory.reduce((s, c) => s + c.approvedMinutes, 0)).toBe(
      l.totals.approvedMinutes,
    );
  });

  it("matches the hours service rule (totalsOf) for approved minutes", () => {
    const rows = [
      row({ id: "1", minutes: 10 }),
      revokedRow({ id: "2", minutes: 20 }),
      row({ id: "3", minutes: 40 }),
    ];
    expect(buildLedger(rows).totals.approvedMinutes).toBe(totalsOf(rows).approvedMinutes);
  });

  it("people: null when the name is not visible (former member), never invented", () => {
    const l = buildLedger([
      row({ id: "1", reviewerId: null, reviewerName: null }),
      row({ id: "2", reviewerId: "r2", reviewerName: "" }),
      revokedRow({ id: "3", revokerId: null, revokerName: null }),
    ]);
    expect(l.entries[0].reviewer).toBeNull();
    expect(l.entries[1].reviewer).toEqual({ id: "r2", name: "" });
    expect(l.revoked[0].revoker).toBeNull();
  });
});
