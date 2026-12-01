import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCohortStream, type RecheckResult } from "@/server/realtime/cohort-stream";
import type { ProgressSnapshot } from "@/server/realtime/snapshot";
import type { SnapshotSource } from "@/server/realtime/snapshot-source";
import { createViewerToken, type TokenRegistry } from "@/server/realtime/viewer-tokens";

/**
 * Stage 8.9: the live-progress stream logic with fakes and a controlled clock - heartbeat,
 * 60 s re-check (every non-"ok" result ends the stream), 10 min lifetime, ordering, outage,
 * and ONE cleanup (unsubscribe + token revoke + slot release) on every kind of ending.
 */
const ORG = "org-a";
const COHORT = "cohort-1";
const TOKEN = "T".repeat(43);
const HASH = "a".repeat(64);

class FakeSource implements SnapshotSource {
  connected = true;
  subscriptions: { args: { orgId: string; cohortId: string; token: string } }[] = [];
  unsubscribed = 0;
  private onSnapshot: ((s: ProgressSnapshot | null) => void) | null = null;
  private onError: ((e: Error) => void) | null = null;
  subscribe(
    args: { orgId: string; cohortId: string; token: string },
    onSnapshot: (s: ProgressSnapshot | null) => void,
    onError: (e: Error) => void,
  ) {
    this.subscriptions.push({ args });
    this.onSnapshot = onSnapshot;
    this.onError = onError;
    return () => {
      this.unsubscribed++;
    };
  }
  isConnected() {
    return this.connected;
  }
  emit(s: ProgressSnapshot | null) {
    this.onSnapshot?.(s);
  }
  fail() {
    this.onError?.(new Error("connection lost"));
  }
}

class FakeTokens implements TokenRegistry {
  issued: { hash: string; orgId: string; cohortId: string; expiresAt: number }[] = [];
  revoked: string[] = [];
  failIssue = false;
  issueDelay: Promise<void> | null = null;
  async issue(hash: string, orgId: string, cohortId: string, expiresAt: number) {
    if (this.issueDelay) await this.issueDelay;
    if (this.failIssue) throw new Error("convex down");
    this.issued.push({ hash, orgId, cohortId, expiresAt });
  }
  async revoke(hash: string) {
    this.revoked.push(hash);
  }
}

const snapshot = (
  revision: number,
  overrides: Partial<ProgressSnapshot> = {},
): ProgressSnapshot => ({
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

function setup(recheck: () => Promise<RecheckResult> = async () => "ok") {
  const source = new FakeSource();
  const tokens = new FakeTokens();
  const controller = new AbortController();
  const closed = { count: 0 };
  const stream = createCohortStream(
    { orgId: ORG, cohortId: COHORT, signal: controller.signal },
    {
      source,
      tokens,
      recheck,
      createToken: async () => ({ token: TOKEN, hash: HASH }),
      onClosed: () => {
        closed.count++;
      },
    },
  );
  const out = { text: "", done: false };
  const reader = stream.getReader();
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      out.text += new TextDecoder().decode(value);
    }
    out.done = true;
  })().catch(() => {
    out.done = true;
  });
  return { source, tokens, controller, closed, out, reader };
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const events = (text: string, name: string) =>
  text
    .split("\n\n")
    .filter((block) => block.startsWith(`event: ${name}\n`))
    .map((block) => JSON.parse(block.split("\ndata: ")[1]));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("opening", () => {
  it("tells the browser to retry after 5 s, registers the token HASH for 15 min, subscribes, says live", async () => {
    const { tokens, source, out } = setup();
    await tick();
    expect(out.text.startsWith("retry: 5000\n\n")).toBe(true);
    expect(tokens.issued).toEqual([
      { hash: HASH, orgId: ORG, cohortId: COHORT, expiresAt: Date.now() + 15 * 60_000 },
    ]);
    expect(source.subscriptions).toEqual([
      { args: { orgId: ORG, cohortId: COHORT, token: TOKEN } },
    ]);
    expect(events(out.text, "status")).toEqual([{ state: "live" }]);
  });

  it("the token itself never appears in anything sent to the browser", async () => {
    const { source, out } = setup();
    await tick();
    source.emit(snapshot(1));
    await tick(15_000);
    expect(out.text).not.toContain(TOKEN);
    expect(out.text).not.toContain(HASH);
  });

  it("if the token cannot be registered (Convex down): ends 'live-unavailable', never subscribes", async () => {
    const source = new FakeSource();
    const tokens = new FakeTokens();
    tokens.failIssue = true;
    let closed = 0;
    const stream = createCohortStream(
      { orgId: ORG, cohortId: COHORT, signal: new AbortController().signal },
      { source, tokens, recheck: async () => "ok", onClosed: () => closed++ },
    );
    const reader = stream.getReader();
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(events(text, "end")).toEqual([{ reason: "live-unavailable" }]);
    expect(source.subscriptions).toEqual([]);
    expect(tokens.revoked).toEqual([]); // nothing was registered
    expect(closed).toBe(1);
  });
});

describe("snapshots", () => {
  it("forwards only HIGHER revisions of THIS cohort; null and other cohorts are ignored", async () => {
    const { source, out } = setup();
    await tick();
    source.emit(snapshot(2));
    source.emit(snapshot(1));
    source.emit(snapshot(2));
    source.emit(null);
    source.emit(snapshot(5, { cohortId: "cohort-2" }));
    source.emit(snapshot(6, { orgId: "org-b" }));
    source.emit(snapshot(3));
    await tick();
    expect(events(out.text, "snapshot").map((s) => s.revision)).toEqual([2, 3]);
  });

  it("sends only the approved fields, even if more arrive", async () => {
    const { source, out } = setup();
    await tick();
    const extra = snapshot(1) as ProgressSnapshot & { secret?: string };
    extra.secret = "x";
    (extra.learners[0] as unknown as Record<string, unknown>).name = "Alice";
    source.emit(extra);
    await tick();
    const [sent] = events(out.text, "snapshot");
    expect(sent).toEqual(snapshot(1));
    expect(out.text).not.toContain("Alice");
  });
});

describe("timing", () => {
  it("heartbeat every 15 seconds", async () => {
    const { out } = setup();
    await tick();
    await tick(14_999);
    expect(out.text).not.toContain(": ping");
    await tick(1);
    await tick(30_000);
    expect(out.text.match(/: ping\n\n/g)).toHaveLength(3);
  });

  it("ends after 10 minutes with 'max-lifetime' and cleans up", async () => {
    const { source, tokens, closed, out } = setup();
    await tick();
    await tick(10 * 60_000);
    expect(events(out.text, "end")).toEqual([{ reason: "max-lifetime" }]);
    expect(source.unsubscribed).toBe(1);
    expect(tokens.revoked).toEqual([HASH]);
    expect(closed.count).toBe(1);
    expect(out.done).toBe(true);
  });
});

describe("the 60-second re-check", () => {
  it.each([
    "session-expired",
    "session-revoked",
    "revalidation-unavailable",
    "access-revoked",
  ] as const)("'%s' ends the stream with that reason and cleans up once", async (result) => {
    const recheck = vi
      .fn<() => Promise<RecheckResult>>()
      .mockResolvedValueOnce("ok")
      .mockResolvedValue(result);
    const { source, tokens, closed, out } = setup(recheck);
    await tick();
    await tick(60_000);
    expect(events(out.text, "end")).toEqual([]); // first check: ok
    await tick(60_000);
    expect(events(out.text, "end")).toEqual([{ reason: result }]);
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(source.unsubscribed).toBe(1);
    expect(tokens.revoked).toEqual([HASH]);
    expect(closed.count).toBe(1);
    // Nothing more after the end.
    const length = out.text.length;
    await tick(120_000);
    expect(out.text.length).toBe(length);
  });

  it("a re-check that throws counts as 'revalidation-unavailable' (fail closed)", async () => {
    const { out } = setup(async () => {
      throw new Error("database down");
    });
    await tick();
    await tick(60_000);
    expect(events(out.text, "end")).toEqual([{ reason: "revalidation-unavailable" }]);
  });

  it("does not re-check before 60 seconds", async () => {
    const recheck = vi.fn(async (): Promise<RecheckResult> => "ok");
    setup(recheck);
    await tick();
    await tick(59_999);
    expect(recheck).not.toHaveBeenCalled();
    await tick(1);
    expect(recheck).toHaveBeenCalledTimes(1);
  });
});

describe("Convex outage", () => {
  it("'paused' only after 10 s without a connection; 'live' again when it returns", async () => {
    const { source, out } = setup();
    await tick();
    source.connected = false;
    await tick(8_000);
    expect(events(out.text, "status")).toEqual([{ state: "live" }]);
    await tick(4_000);
    expect(events(out.text, "status")).toEqual([{ state: "live" }, { state: "paused" }]);
    source.connected = true;
    await tick(2_000);
    expect(events(out.text, "status")).toEqual([
      { state: "live" },
      { state: "paused" },
      { state: "live" },
    ]);
  });

  it("a subscription error also leads to 'paused'; the next snapshot clears it", async () => {
    const { source, out } = setup();
    await tick();
    source.fail();
    await tick(12_000);
    expect(events(out.text, "status").at(-1)).toEqual({ state: "paused" });
    source.emit(snapshot(1));
    await tick(2_000);
    expect(events(out.text, "status").at(-1)).toEqual({ state: "live" });
  });
});

describe("cleanup on every ending", () => {
  it("browser disconnect (abort): unsubscribe, revoke, release - once; nothing sent after", async () => {
    const { source, tokens, closed, controller, out } = setup();
    await tick();
    controller.abort();
    await tick();
    controller.abort();
    expect(source.unsubscribed).toBe(1);
    expect(tokens.revoked).toEqual([HASH]);
    expect(closed.count).toBe(1);
    const length = out.text.length;
    await tick(60_000);
    expect(out.text.length).toBe(length);
  });

  it("stream cancelled by the reader: same single cleanup", async () => {
    const { source, tokens, closed, reader } = setup();
    await tick();
    await reader.cancel();
    expect(source.unsubscribed).toBe(1);
    expect(tokens.revoked).toEqual([HASH]);
    expect(closed.count).toBe(1);
  });

  it("disconnect while the token is still being registered: the token is revoked, no subscription", async () => {
    const source = new FakeSource();
    const tokens = new FakeTokens();
    let release!: () => void;
    tokens.issueDelay = new Promise<void>((r) => (release = r));
    const controller = new AbortController();
    let closed = 0;
    const stream = createCohortStream(
      { orgId: ORG, cohortId: COHORT, signal: controller.signal },
      {
        source,
        tokens,
        recheck: async () => "ok",
        createToken: async () => ({ token: TOKEN, hash: HASH }),
        onClosed: () => closed++,
      },
    );
    const reader = stream.getReader();
    void reader.read();
    await tick();
    controller.abort();
    release();
    await tick();
    expect(source.subscriptions).toEqual([]);
    expect(tokens.revoked).toEqual([HASH]);
    expect(closed).toBe(1);
  });
});

describe("createViewerToken", () => {
  it("32 random bytes as 43 base64url characters; the hash is its SHA-256", async () => {
    vi.useRealTimers();
    const a = await createViewerToken();
    const b = await createViewerToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.token).not.toBe(b.token);
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(a.token).digest("hex")).toBe(a.hash);
  });
});
