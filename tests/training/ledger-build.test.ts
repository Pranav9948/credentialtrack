import { describe, expect, it } from "vitest";
import { buildLedger, type LedgerRow } from "@/server/training/ledger";
import { totalsOf } from "@/server/training/hours";

/** Stage 10.6: the pure ledger builder - order, running total, category totals, revoked rows. */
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
  ...over,
});

describe("buildLedger", () => {
  it("empty: no entries, zero totals, every category listed", () => {
    const l = buildLedger([]);
    expect(l.entries).toEqual([]);
    expect(l.totals.approvedMinutes).toBe(0);
    expect(l.totals.revokedMinutes).toBe(0);
    expect(l.totals.byCategory.map((c) => c.category)).toEqual([
      "classroom",
      "practical",
      "online",
      "supervised_placement",
      "other",
    ]);
    expect(l.totals.byCategory.every((c) => c.approvedMinutes === 0)).toBe(true);
  });

  it("orders by activity date, then approval time, then id (input order does not matter)", () => {
    const rows = [
      row({ id: "c", activityDate: "2026-01-12" }),
      row({ id: "b", activityDate: "2026-01-10", reviewedAt: new Date("2026-01-13T00:00:00Z") }),
      row({ id: "a2", activityDate: "2026-01-10" }),
      row({ id: "a1", activityDate: "2026-01-10" }),
      row({ id: "z", activityDate: "2026-01-02" }),
    ];
    const ids = buildLedger(rows).entries.map((e) => e.id);
    expect(ids).toEqual(["z", "a1", "a2", "b", "c"]);
    expect(buildLedger([...rows].reverse()).entries.map((e) => e.id)).toEqual(ids);
  });

  it("running total adds approved minutes only; revoked rows keep the previous total", () => {
    const l = buildLedger([
      row({ id: "1", activityDate: "2026-01-01", minutes: 30 }),
      row({
        id: "2",
        activityDate: "2026-01-02",
        minutes: 500,
        status: "revoked",
        revokedAt: new Date("2026-01-05T00:00:00Z"),
        revocationReason: "Duplicate",
      }),
      row({ id: "3", activityDate: "2026-01-03", minutes: 45 }),
    ]);
    expect(l.entries.map((e) => [e.id, e.counted, e.runningApprovedMinutes])).toEqual([
      ["1", true, 30],
      ["2", false, 30],
      ["3", true, 75],
    ]);
    expect(l.entries[1]).toMatchObject({ status: "revoked", revocationReason: "Duplicate" });
    expect(l.totals).toMatchObject({ approvedMinutes: 75, revokedMinutes: 500 });
    // The last running total is the approved total.
    expect(l.entries.at(-1)!.runningApprovedMinutes).toBe(l.totals.approvedMinutes);
  });

  it("category totals: approved only, summing to the approved total", () => {
    const l = buildLedger([
      row({ id: "1", category: "classroom", minutes: 60 }),
      row({ id: "2", category: "classroom", minutes: 30 }),
      row({ id: "3", category: "online", minutes: 15 }),
      row({ id: "4", category: "online", minutes: 999, status: "revoked", revocationReason: "r" }),
      row({ id: "5", category: "supervised_placement", minutes: 120 }),
    ]);
    const by = Object.fromEntries(l.totals.byCategory.map((c) => [c.category, c.approvedMinutes]));
    expect(by).toEqual({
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
      row({ id: "2", minutes: 20, status: "revoked", revocationReason: "r" }),
      row({ id: "3", minutes: 40 }),
    ];
    expect(buildLedger(rows).totals.approvedMinutes).toBe(totalsOf(rows).approvedMinutes);
  });

  it("reviewer: null when the name is not visible (former member)", () => {
    const l = buildLedger([
      row({ id: "1", reviewerId: null, reviewerName: null }),
      row({ id: "2", reviewerId: "r2", reviewerName: "" }),
    ]);
    expect(l.entries[0].reviewer).toBeNull();
    expect(l.entries[1].reviewer).toEqual({ id: "r2", name: "" });
  });
});
