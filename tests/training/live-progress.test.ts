import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  MAX_FAILED_ATTEMPTS,
  parseSnapshot,
  startLiveProgress,
  type EventSourceLike,
  type LiveSummary,
  type LiveView,
} from "@/app/org/[slug]/_training/live-progress";
import { LiveProgressPanel } from "@/app/org/[slug]/_training/live-progress-panel";

/**
 * Stage 8.10: the browser side of live cohort progress, with a fake EventSource (no browser,
 * no network). Ordering, reconnects, end reasons, fallback and cleanup.
 */
const COHORT = "11111111-1111-4111-8111-111111111111";
const URL_ = `/org/acme/cohorts/${COHORT}/progress/stream`;

class FakeEventSource implements EventSourceLike {
  static all: FakeEventSource[] = [];
  readyState = 0;
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, listener: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  /** What the server sends (after JSON). */
  emit(type: string, data: unknown) {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    for (const l of this.listeners.get(type) ?? []) l({ data: text } as MessageEvent);
  }
  /** Connection lost: the browser will retry (readyState 0) or has given up (2). */
  drop(readyState: 0 | 2 = 0) {
    this.readyState = readyState;
    this.onerror?.(new Event("error"));
  }
}

const summary = (over: Partial<LiveSummary> = {}): LiveSummary => ({
  activeLearners: 3,
  completedLearners: 1,
  withdrawnLearners: 0,
  requirementsConfigured: true,
  averagePercent: 40,
  allRequirementsMet: 0,
  ...over,
});
const snapshot = (revision: number, over: Record<string, unknown> = {}) => ({
  orgId: "org-1",
  cohortId: COHORT,
  revision,
  computedAt: "2026-12-01T10:15:00.000Z",
  summary: summary({ averagePercent: revision }),
  learners: [
    {
      enrollmentId: "e1",
      status: "active",
      percent: revision,
      complete: false,
      metCount: 0,
      totalCount: 1,
    },
  ],
  ...over,
});

function setup(maxFailedAttempts?: number) {
  FakeEventSource.all = [];
  const views: LiveView[] = [];
  const controller = startLiveProgress({
    url: URL_,
    cohortId: COHORT,
    onChange: (v) => views.push(v),
    createEventSource: (url) => new FakeEventSource(url),
    maxFailedAttempts,
  });
  const es = () => FakeEventSource.all.at(-1)!;
  const last = () => views.at(-1)!;
  return { controller, views, es, last };
}

describe("connecting and the first snapshot", () => {
  it("opens ONE same-origin EventSource to the stream URL (no token in it)", () => {
    const { es } = setup();
    expect(FakeEventSource.all).toHaveLength(1);
    expect(es().url).toBe(URL_);
    expect(es().url).not.toMatch(/token|secret|convex/i);
  });

  it("connecting -> live; the snapshot replaces the page numbers", () => {
    const { es, last, views } = setup();
    expect(views).toEqual([]); // starts as "connecting" (initial state), page numbers shown
    es().emit("status", { state: "live" });
    expect(last().state).toEqual({ kind: "live" });
    expect(last().snapshot).toBeNull();
    es().emit("snapshot", snapshot(4));
    expect(last().snapshot).toEqual({
      revision: 4,
      computedAt: "2026-12-01T10:15:00.000Z",
      summary: summary({ averagePercent: 4 }),
    });
  });

  it("keeps only the approved summary fields (learner rows and unknown fields dropped)", () => {
    const { es, last } = setup();
    const s = snapshot(1);
    (s.summary as Record<string, unknown>).secretNote = "x";
    es().emit("snapshot", { ...s, token: "should-not-be-kept" });
    expect(JSON.stringify(last().snapshot)).not.toMatch(/secretNote|should-not-be-kept|e1/);
    expect(Object.keys(last().snapshot!.summary).sort()).toEqual(Object.keys(summary()).sort());
  });
});

describe("ordering", () => {
  it("newer revisions replace the display; older and equal ones are ignored", () => {
    const { es, last } = setup();
    es().emit("snapshot", snapshot(5));
    es().emit("snapshot", snapshot(7));
    es().emit("snapshot", snapshot(6));
    es().emit("snapshot", snapshot(7));
    expect(last().snapshot!.revision).toBe(7);
    expect(last().snapshot!.summary.averagePercent).toBe(7);
    es().emit("snapshot", snapshot(8));
    expect(last().snapshot!.revision).toBe(8);
  });

  it("ignores snapshots of another cohort and malformed data", () => {
    const { es, views } = setup();
    es().emit("snapshot", snapshot(9, { cohortId: "22222222-2222-4222-8222-222222222222" }));
    es().emit("snapshot", "not json");
    es().emit("snapshot", snapshot(9, { revision: -1 }));
    es().emit("snapshot", snapshot(9, { summary: { activeLearners: "3" } }));
    expect(views).toEqual([]);
  });

  it("the revision rule holds across reconnects (an older snapshot after reconnect is ignored)", () => {
    const { es, last } = setup();
    es().emit("snapshot", snapshot(10));
    es().emit("end", { reason: "max-lifetime" });
    es().drop(0); // the server closed; the browser reconnects on the same EventSource
    expect(last().state).toEqual({ kind: "reconnecting" });
    es().emit("status", { state: "live" });
    es().emit("snapshot", snapshot(9)); // e.g. a stale copy
    expect(last().snapshot!.revision).toBe(10);
    es().emit("snapshot", snapshot(11));
    expect(last().snapshot!.revision).toBe(11);
  });
});

describe("connection states", () => {
  it("a dropped connection -> reconnecting; back -> live", () => {
    const { es, last } = setup();
    es().emit("status", { state: "live" });
    es().drop(0);
    expect(last().state).toEqual({ kind: "reconnecting" });
    es().emit("status", { state: "live" });
    expect(last().state).toEqual({ kind: "live" });
  });

  it("paused while Convex is down; a snapshot does not hide 'paused'; live again after", () => {
    const { es, last } = setup();
    es().emit("status", { state: "live" });
    es().emit("status", { state: "paused" });
    expect(last().state).toEqual({ kind: "paused" });
    es().emit("snapshot", snapshot(3));
    expect(last().state).toEqual({ kind: "paused" });
    es().emit("status", { state: "live" });
    expect(last().state).toEqual({ kind: "live" });
  });

  it.each([
    ["session-expired", "signed-out"],
    ["session-revoked", "signed-out"],
    ["access-revoked", "no-access"],
    ["revalidation-unavailable", "unavailable"],
    ["something-new", "unavailable"],
  ])("end '%s' -> stops for good (%s) and closes the EventSource", (reason, end) => {
    const { es, last } = setup();
    es().emit("snapshot", snapshot(2));
    es().emit("end", { reason });
    expect(last().state).toEqual({ kind: "ended", end });
    expect(es().closed).toBe(true);
    expect(last().snapshot!.revision).toBe(2); // the last numbers stay on screen
  });

  it(`gives up after ${MAX_FAILED_ATTEMPTS} attempts in a row that never get live`, () => {
    const { es, last } = setup();
    for (let i = 1; i < MAX_FAILED_ATTEMPTS; i++) {
      es().drop(0);
      expect(last().state).toEqual({ kind: "reconnecting" });
    }
    es().drop(0);
    expect(last().state).toEqual({ kind: "ended", end: "unavailable" });
    expect(es().closed).toBe(true);
  });

  it("'live-unavailable' ends count as failed attempts; reaching live resets the count", () => {
    const { es, last } = setup(3);
    es().emit("end", { reason: "live-unavailable" });
    es().drop(0); // the announced close is not counted twice
    es().emit("end", { reason: "live-unavailable" });
    es().drop(0);
    expect(last().state).toEqual({ kind: "reconnecting" });
    es().emit("status", { state: "live" }); // reset
    es().drop(0);
    es().drop(0);
    expect(last().state).toEqual({ kind: "reconnecting" });
    es().drop(0);
    expect(last().state).toEqual({ kind: "ended", end: "unavailable" });
  });
});

describe("failure -> fallback to the PostgreSQL numbers", () => {
  it("refused by the server (401/403/404/429/503: the browser closes) -> ended, no snapshot", () => {
    const { es, last } = setup();
    es().drop(2);
    expect(last()).toEqual({ state: { kind: "ended", end: "unavailable" }, snapshot: null });
    expect(es().closed).toBe(true);
  });

  it("'Try again' opens a fresh EventSource; only after an 'unavailable' end", () => {
    const { es, last, controller } = setup();
    es().emit("end", { reason: "revalidation-unavailable" });
    controller.retry();
    expect(FakeEventSource.all).toHaveLength(2);
    expect(FakeEventSource.all[0].closed).toBe(true);
    expect(last().state).toEqual({ kind: "connecting" });
    es().emit("status", { state: "live" });
    expect(last().state).toEqual({ kind: "live" });
    controller.retry(); // not ended: nothing happens
    expect(FakeEventSource.all).toHaveLength(2);
  });

  it("no 'Try again' after a signed-out or no-access end", () => {
    for (const reason of ["session-revoked", "access-revoked"]) {
      const { es, controller } = setup();
      es().emit("end", { reason });
      controller.retry();
      expect(FakeEventSource.all).toHaveLength(1);
    }
  });

  it("the panel renders the PostgreSQL numbers while connecting (server render)", () => {
    const html = renderToString(
      createElement(LiveProgressPanel, {
        streamUrl: URL_,
        cohortId: COHORT,
        initial: summary({ averagePercent: 55 }),
        asOf: "2026-12-01T09:00:00.000Z",
      }),
    );
    expect(html).toContain("Connecting…");
    expect(html).toContain("55%");
    // Stage 12.12: training hours are no longer shown (learners do not log hours).
    expect(html).not.toContain("1h 35m");
    expect(html).not.toContain("Approved hours");
    expect(html).toContain("Page data as of 2026-12-01 09:00 UTC");
  });
});

describe("cleanup", () => {
  it("close() (unmount / leaving the page) closes the EventSource; nothing after; idempotent", () => {
    const { es, views, controller } = setup();
    es().emit("status", { state: "live" });
    const before = views.length;
    controller.close();
    controller.close();
    expect(es().closed).toBe(true);
    es().emit("snapshot", snapshot(20));
    es().emit("status", { state: "paused" });
    es().drop(0);
    controller.retry();
    expect(views).toHaveLength(before);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("events from a replaced EventSource are ignored", () => {
    const { controller, last } = setup();
    const first = FakeEventSource.all[0];
    first.emit("end", { reason: "revalidation-unavailable" });
    controller.retry();
    first.emit("snapshot", snapshot(99));
    expect(last().snapshot).toBeNull();
  });
});

describe("parseSnapshot", () => {
  it("accepts null average / all-met (no requirements)", () => {
    const s = snapshot(1, {
      summary: summary({
        requirementsConfigured: false,
        averagePercent: null,
        allRequirementsMet: null,
      }),
    });
    expect(parseSnapshot(JSON.stringify(s), COHORT)?.summary.averagePercent).toBeNull();
  });
});
