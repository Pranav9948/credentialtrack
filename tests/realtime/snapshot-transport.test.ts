import { describe, expect, it } from "vitest";
import { buildCohortSnapshot, type CohortProgressInputs } from "@/server/realtime/snapshot";
import { FakeTransport } from "@/server/realtime/transport";
import { calculateProgress, summarizeCohort } from "@/server/training/progress-calc";

/** Stage 8.7: snapshot builder (bounded, calculator-based) and the fake transport's rules. */

const inputs: CohortProgressInputs = {
  revision: 7,
  requirements: [
    { id: "r-hours", kind: "min_hours", minMinutes: 600, courseId: null, moduleId: null },
    { id: "r-course", kind: "course", minMinutes: null, courseId: "c1", moduleId: null },
  ],
  enrollments: [
    { id: "e1", status: "active", approvedMinutes: 300, pendingMinutes: 60 },
    { id: "e2", status: "active", approvedMinutes: 600, pendingMinutes: 0 },
    { id: "e3", status: "withdrawn", approvedMinutes: 600, pendingMinutes: 0 },
  ],
  completions: [
    { enrollmentId: "e1", kind: "course", courseId: "c1", moduleId: null, status: "revoked" },
    { enrollmentId: "e2", kind: "course", courseId: "c1", moduleId: null, status: "active" },
  ],
};

describe("buildCohortSnapshot", () => {
  const snap = buildCohortSnapshot("org-1", "cohort-1", inputs, new Date("2026-12-01T10:00:00Z"));

  it("contains exactly the approved fields - no names, e-mails, notes or user ids", () => {
    expect(Object.keys(snap).sort()).toEqual(
      ["cohortId", "computedAt", "learners", "orgId", "revision", "summary"].sort(),
    );
    for (const l of snap.learners) {
      expect(Object.keys(l).sort()).toEqual(
        [
          "approvedMinutes",
          "complete",
          "enrollmentId",
          "metCount",
          "pendingMinutes",
          "percent",
          "status",
          "totalCount",
        ].sort(),
      );
    }
    expect(snap).toMatchObject({ orgId: "org-1", cohortId: "cohort-1", revision: 7 });
    expect(snap.computedAt).toBe("2026-12-01T10:00:00.000Z");
  });

  it("uses the existing calculator: same percents and summary", () => {
    const reqs = [
      { id: "r-hours", kind: "min_hours" as const, minMinutes: 600, course: null, module: null },
      {
        id: "r-course",
        kind: "course" as const,
        minMinutes: null,
        course: { id: "c1" },
        module: null,
      },
    ];
    const e1 = calculateProgress(reqs, 300, [
      { kind: "course", courseId: "c1", moduleId: null, status: "revoked" },
    ]);
    expect(snap.learners.find((l) => l.enrollmentId === "e1")).toMatchObject({
      percent: e1.percent, // 25: half the hours, course revoked
      complete: false,
      metCount: 0,
      totalCount: 2,
      approvedMinutes: 300,
      pendingMinutes: 60,
    });
    expect(e1.percent).toBe(25);
    expect(snap.learners.find((l) => l.enrollmentId === "e2")).toMatchObject({
      percent: 100,
      complete: true,
    });
    const rows = snap.learners.map((l) => ({
      enrollmentId: l.enrollmentId,
      status: l.status,
      hours: { approvedMinutes: l.approvedMinutes, pendingMinutes: l.pendingMinutes },
      progress: calculateProgress(
        reqs,
        l.approvedMinutes,
        inputs.completions.filter((c) => c.enrollmentId === l.enrollmentId),
      ),
    }));
    expect(snap.summary).toEqual(summarizeCohort(rows, { requirementsConfigured: true }));
    expect(snap.summary).toMatchObject({
      activeLearners: 2,
      withdrawnLearners: 1,
      averagePercent: 62,
    });
  });

  it("a cohort without requirements or learners", () => {
    const empty = buildCohortSnapshot("o", "c", {
      revision: 1,
      requirements: [],
      enrollments: [],
      completions: [],
    });
    expect(empty.learners).toEqual([]);
    expect(empty.summary).toMatchObject({
      requirementsConfigured: false,
      averagePercent: null,
      activeLearners: 0,
    });
  });
});

describe("FakeTransport (the revision rule every transport must follow)", () => {
  const snapshot = (revision: number) => buildCohortSnapshot("o", "c", { ...inputs, revision });
  const signal = () => new AbortController().signal;

  it("stores a newer revision; an older one never replaces it; a duplicate is ignored", async () => {
    const t = new FakeTransport();
    expect(await t.publish(snapshot(5), signal())).toBe("stored");
    expect(await t.publish(snapshot(3), signal())).toBe("stale");
    expect(await t.publish(snapshot(5), signal())).toBe("stale");
    expect(t.store.get("c")?.revision).toBe(5);
    expect(await t.publish(snapshot(6), signal())).toBe("stored");
    expect(t.store.get("c")?.revision).toBe(6);
  });

  it("out-of-order arrival: whatever the order, the highest revision wins", async () => {
    const t = new FakeTransport();
    await Promise.all([9, 4, 12, 7].map((r) => t.publish(snapshot(r), signal())));
    expect(t.store.get("c")?.revision).toBe(12);
  });

  it("can be told to fail", async () => {
    const t = new FakeTransport();
    t.failNext = 1;
    await expect(t.publish(snapshot(1), signal())).rejects.toThrow("fake transport failure");
    expect(t.store.size).toBe(0);
    expect(await t.publish(snapshot(1), signal())).toBe("stored");
  });

  it("can hang until aborted (time limits)", async () => {
    const t = new FakeTransport();
    t.delayMs = 10_000;
    const controller = new AbortController();
    const pending = t.publish(snapshot(1), controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(t.store.size).toBe(0);
  });
});
