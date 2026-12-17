import { describe, expect, it } from "vitest";
import {
  EVENT_STATUS,
  STATUS_OPTIONS,
  attemptsText,
  auditText,
  eventRangeText,
  eventsHref,
  groupAttempts,
  hasEventFilters,
  missingName,
  outcomeOf,
  pausedText,
  replayState,
  resultText,
} from "@/app/org/[slug]/settings/integrations/events/event-format";
import { INBOUND_EVENT_STATUSES } from "@/server/db/schema";
import {
  EVENT_STATUS_FILTERS,
  parseEventQuery,
  type EventAttempt,
  type EventAuditEntry,
} from "@/server/integrations/events";

/** Stage 13.6 Gate 3: texts and addresses of the event pages (pure). */
const ID = "6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30";
const BASE = "/org/acme/settings/integrations/events";
const at = new Date("2026-12-15T10:00:00Z");

describe("statuses", () => {
  it("has a text for every status and filter value, and shows no database word", () => {
    expect(Object.keys(EVENT_STATUS).sort()).toEqual([...INBOUND_EVENT_STATUSES].sort());
    expect(STATUS_OPTIONS.map((o) => o.value).sort()).toEqual([...EVENT_STATUS_FILTERS].sort());
    expect(STATUS_OPTIONS.map((o) => o.label).join()).not.toMatch(/_|dead/i);
  });
});

describe("eventsHref", () => {
  it("leaves out default values", () => {
    expect(eventsHref("acme")).toBe(BASE);
    expect(eventsHref("acme", { status: "all", page: 1, pageSize: 25 })).toBe(BASE);
  });

  it("gives an address that is read back as the same query", () => {
    const query = {
      status: "needs_attention",
      integration: ID,
      type: "enrollment.requested",
      from: "2026-12-01",
      to: "2026-12-15",
      page: 3,
      pageSize: 50,
    } as const;
    const url = new URL(eventsHref("acme", query), "http://localhost");
    expect(url.pathname).toBe(BASE);
    expect(parseEventQuery(Object.fromEntries(url.searchParams))).toEqual({ query, invalid: {} });
  });

  it("encodes the organization", () => {
    expect(eventsHref("a/../b")).toBe("/org/a%2F..%2Fb/settings/integrations/events");
  });
});

describe("list texts", () => {
  it("hasEventFilters ignores the page and the page size", () => {
    const q = { status: "all", page: 4, pageSize: 100 } as const;
    expect(hasEventFilters(q)).toBe(false);
    expect(hasEventFilters({ ...q, status: "failed" })).toBe(true);
    for (const key of ["integration", "type", "from", "to"]) {
      expect(hasEventFilters({ ...q, [key]: "x" }), key).toBe(true);
    }
  });

  it("eventRangeText", () => {
    const d = { page: 1, pageSize: 25, total: 0, limited: false, items: [] as unknown[] };
    expect(eventRangeText(d)).toBe("0 events");
    expect(eventRangeText({ ...d, total: 1, items: [1] })).toBe("Showing 1–1 of 1 event");
    expect(eventRangeText({ ...d, page: 2, total: 30, items: [1, 2, 3, 4, 5] })).toBe(
      "Showing 26–30 of 30 events",
    );
    expect(eventRangeText({ ...d, total: 1000, limited: true, items: Array(25) })).toBe(
      "Showing 1–25 of the newest 1,000 events",
    );
  });

  it("attemptsText mentions replays only when there were any", () => {
    expect(attemptsText({ attempts: 2, maxAttempts: 6, replayCount: 0 })).toBe("2 of 6");
    expect(attemptsText({ attempts: 1, maxAttempts: 6, replayCount: 2 })).toBe(
      "1 of 6, replayed 2×",
    );
  });

  it("pausedText: only a waiting event of a disabled integration", () => {
    const of = (status: "pending" | "retrying" | "failed", integration: "active" | "disabled") =>
      pausedText({ status, integration: { id: ID, name: "x", status: integration } });
    expect(of("pending", "disabled")).toContain("Paused");
    expect(of("retrying", "disabled")).toContain("Paused");
    expect(of("failed", "disabled")).toBeNull();
    expect(of("pending", "active")).toBeNull();
  });
});

describe("detail texts", () => {
  it("groups the attempts by delivery, newest first", () => {
    const a = (replayNo: number, attemptNo: number): EventAttempt => ({
      replayNo,
      attemptNo,
      startedAt: at,
      finishedAt: at,
      outcome: null,
      reason: null,
    });
    const groups = groupAttempts([a(2, 1), a(1, 2), a(1, 1), a(0, 1)]);
    expect(groups.map((g) => [g.title, g.attempts.length])).toEqual([
      ["Replay 2", 1],
      ["Replay 1", 2],
      ["Original", 1],
    ]);
    expect(groupAttempts([])).toEqual([]);
  });

  it("outcomes, results and missing names", () => {
    expect(outcomeOf({ outcome: null }).label).toBe("Running");
    expect(outcomeOf({ outcome: "lease_expired" }).label).toBe("Stopped unexpectedly");
    expect(resultText("created")).toBe("Enrollment created.");
    expect(resultText("pong")).toBe("Connection works.");
    expect(resultText(null)).toBeNull();
    expect(missingName(null)).toBe("Not found in this organization");
    expect(missingName(at)).toContain("Deleted on 15 Dec 2026");
  });

  it("audit entries", () => {
    const text = (e: Partial<EventAuditEntry>) =>
      auditText({
        action: "replayed",
        at,
        actor: { kind: "member", name: "Mia" },
        replayNo: 1,
        source: "web",
        ...e,
      });
    expect(text({})).toBe("Replay 1 requested by Mia");
    expect(text({ source: "api" })).toBe("Replay 1 requested through the API, acting as Mia");
    expect(text({ actor: { kind: "former_member" }, replayNo: null })).toBe(
      "Replay requested by a former member",
    );
    expect(text({ action: "dead_lettered", actor: { kind: "system" } })).toBe(
      "Gave up after the last automatic attempt (System)",
    );
  });
});

/** Stage 13.6 Gate 4 (T22): the button, or the reason why there is none. */
describe("replayState", () => {
  const of = (e: {
    status?: (typeof INBOUND_EVENT_STATUSES)[number];
    integration?: "active" | "disabled" | "archived";
    replayCount?: number;
    dataDeletedAt?: Date | null;
  }) =>
    replayState({
      status: e.status ?? "failed",
      replayCount: e.replayCount ?? 0,
      dataDeletedAt: e.dataDeletedAt ?? null,
      integration: { id: ID, name: "x", status: e.integration ?? "active" },
    });

  it("only failed and dead-lettered events can be replayed", () => {
    expect(
      Object.fromEntries(INBOUND_EVENT_STATUSES.map((s) => [s, of({ status: s }).kind])),
    ).toEqual({
      pending: "queued",
      processing: "queued",
      retrying: "queued",
      succeeded: "blocked",
      failed: "possible",
      dead_lettered: "possible",
    });
    expect(of({ status: "succeeded" }).text).toContain("finished");
  });

  it.each(["failed", "dead_lettered"] as const)(
    "%s: every known obstacle has its reason",
    (status) => {
      const reason = (e: Parameters<typeof of>[0]) => {
        const state = of({ status, ...e });
        expect(state.kind).toBe("blocked");
        return state.text;
      };
      expect(reason({ integration: "archived" })).toContain("archived");
      expect(reason({ integration: "disabled" })).toContain("Enable it");
      expect(reason({ dataDeletedAt: at })).toContain("deleted");
      expect(reason({ replayCount: 100 })).toContain("100 times");
      expect(of({ status, replayCount: 99 }).kind).toBe("possible");
      // A permanent obstacle is named first: enabling the integration would not help.
      expect(reason({ integration: "disabled", dataDeletedAt: at })).toContain("deleted");
    },
  );
});
