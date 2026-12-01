import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccessTokenStatus } from "@/server/auth/cognito-user";
import type { ProgressSnapshot } from "@/server/realtime/snapshot";
import type { SnapshotSource } from "@/server/realtime/snapshot-source";
import type { StreamEnvironment } from "@/server/realtime/stream-deps";
import type { TokenRegistry } from "@/server/realtime/viewer-tokens";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 8.9: the live-progress SSE route end to end - real route handler, real session cookie,
 * real permission checks against the test database (restricted app role). Only Convex and
 * Cognito are replaced (through the stream environment), and the timings are shortened.
 */

// ------------------------------------------------------------------ fake outside world
class FakeSource implements SnapshotSource {
  subscribed = 0;
  unsubscribed = 0;
  listeners: ((s: ProgressSnapshot | null) => void)[] = [];
  subscribe(_args: unknown, onSnapshot: (s: ProgressSnapshot | null) => void) {
    this.subscribed++;
    this.listeners.push(onSnapshot);
    return () => {
      this.unsubscribed++;
    };
  }
  isConnected() {
    return true;
  }
}
class FakeTokens implements TokenRegistry {
  issued: string[] = [];
  revoked: string[] = [];
  async issue(hash: string) {
    this.issued.push(hash);
  }
  async revoke(hash: string) {
    this.revoked.push(hash);
  }
}

const state: {
  configured: boolean;
  source: FakeSource;
  tokens: FakeTokens;
  cognito: AccessTokenStatus;
  cognitoCalls: string[];
  limits: { perUser: number; perProcess: number };
} = {
  configured: true,
  source: new FakeSource(),
  tokens: new FakeTokens(),
  cognito: "valid",
  cognitoCalls: [],
  limits: { perUser: 3, perProcess: 100 },
};

vi.mock("@/server/realtime/stream-deps", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/realtime/stream-deps")>();
  return {
    ...real,
    getStreamEnvironment: (): StreamEnvironment | null =>
      state.configured
        ? {
            source: state.source,
            tokens: state.tokens,
            verifyAccessToken: async (token: string) => {
              state.cognitoCalls.push(token);
              return state.cognito;
            },
            timings: { recheckMs: 60, heartbeatMs: 5_000, maxLifetimeMs: 20_000 },
            limits: state.limits,
          }
        : null,
  };
});

describe.skipIf(!hasTestDatabase)("live progress stream route (real database)", () => {
  type Handler = (
    req: NextRequest,
    ctx: { params: Promise<{ slug: string; cohortId: string }> },
  ) => Promise<Response>;
  let GET: Handler;
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let deps: typeof import("@/server/realtime/stream-deps");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mkUser = (label: string) => {
    const sub = `t89sse-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `SSE ${label}` };
  };
  type User = ReturnType<typeof mkUser>;
  const OWNER = mkUser("owner");
  const COORD = mkUser("coord");
  const ASSESSOR = mkUser("assessor");
  const LEARNER = mkUser("learner");
  const DEMOTED = mkUser("demoted"); // coordinator -> learner during a stream
  const REMOVED = mkUser("removed"); // membership deleted during a stream
  const B_COORD = mkUser("b-coord");
  const S_COORD = mkUser("s-coord"); // organization suspended during a stream
  const ALL = [OWNER, COORD, ASSESSOR, LEARNER, DEMOTED, REMOVED, B_COORD, S_COORD];

  const A = {
    id: randomUUID(),
    slug: `t89sse-${run}-a`,
    program: randomUUID(),
    cohort: randomUUID(),
  };
  const B = {
    id: randomUUID(),
    slug: `t89sse-${run}-b`,
    program: randomUUID(),
    cohort: randomUUID(),
  };
  const S = {
    id: randomUUID(),
    slug: `t89sse-${run}-s`,
    program: randomUUID(),
    cohort: randomUUID(),
  };

  const SECRET_ACCESS_TOKEN = `synthetic-access-${run}`;

  async function open(
    as: User | null,
    o: { slug?: string; cohortId?: string; accessTokenExpiresAt?: number } = {},
  ) {
    const headers = new Headers();
    if (as) {
      const session = helpers.makeSession({
        user: { sub: as.sub, email: as.email, name: as.name, dbUserId: as.id },
        accessToken: SECRET_ACCESS_TOKEN,
        ...(o.accessTokenExpiresAt ? { accessTokenExpiresAt: o.accessTokenExpiresAt } : {}),
      });
      const cookies = await helpers.sessionCookie(session);
      headers.set("cookie", `ct_session=${cookies.ct_session}`);
    }
    const req = new NextRequest("http://localhost:3000/org/x/cohorts/y/progress/stream", {
      headers,
    });
    return GET(req, {
      params: Promise.resolve({ slug: o.slug ?? A.slug, cohortId: o.cohortId ?? A.cohort }),
    });
  }

  /** Reads the SSE body until an `end` event (or the timeout). */
  async function readUntilEnd(res: Response, timeoutMs = 5_000) {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<null>((r) => setTimeout(() => r(null), deadline - Date.now())),
      ]);
      if (!next || next.done) break;
      text += decoder.decode(next.value);
      if (text.includes("event: end")) break;
    }
    await reader.cancel().catch(() => undefined);
    const end = /event: end\ndata: (.*)\n/.exec(text);
    return { text, reason: end ? (JSON.parse(end[1]) as { reason: string }).reason : null };
  }
  /** Reads until the stream says "live" (opened, subscribed), keeps the reader. */
  async function readUntilLive(res: Response) {
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes('"state":"live"')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    return reader;
  }
  const waitFor = async (check: () => boolean, ms = 2_000) => {
    const deadline = Date.now() + ms;
    while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    return check();
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    GET = (await import("@/app/org/[slug]/cohorts/[cohortId]/progress/stream/route"))
      .GET as unknown as Handler;
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    deps = await import("@/server/realtime/stream-deps");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    for (const u of ALL) {
      await admin.query("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    for (const o of [A, B, S]) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'SSE Org',$3)",
        [o.id, o.slug, OWNER.id],
      );
      await admin.query(
        "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,'P',$3)",
        [o.program, o.id, OWNER.id],
      );
      await admin.query(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'C','2027-01-01','2027-06-30','active')`,
        [o.cohort, o.id, o.program],
      );
    }
    for (const [o, u, role] of [
      [A, OWNER, "owner"],
      [A, COORD, "coordinator"],
      [A, ASSESSOR, "assessor"],
      [A, LEARNER, "learner"],
      [A, DEMOTED, "coordinator"],
      [A, REMOVED, "coordinator"],
      [B, B_COORD, "coordinator"],
      [S, S_COORD, "coordinator"],
    ] as const) {
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)",
        [o.id, u.id, role],
      );
    }
  });

  afterEach(() => {
    state.configured = true;
    state.cognito = "valid";
    state.cognitoCalls = [];
    state.source = new FakeSource();
    state.tokens = new FakeTokens();
    state.limits = { perUser: 3, perProcess: 100 };
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, S.id]]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [ALL.map((u) => u.id)]);
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------ before streaming

  it.each<[string, User | null, { slug?: string; cohortId?: string }, number]>([
    ["not signed in", null, {}, 401],
    ["learner (no enrollments:view)", LEARNER, {}, 403],
    ["member of another organization", B_COORD, {}, 404],
    ["unknown cohort", COORD, { cohortId: randomUUID() }, 404],
    ["malformed cohort id", COORD, { cohortId: "not-a-uuid" }, 404],
    ["cohort of another organization", COORD, { cohortId: B.cohort }, 404],
  ])("%s -> %i, nothing subscribed, no token issued", async (_l, who, o, status) => {
    const res = await open(who, o);
    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(state.source.subscribed).toBe(0);
    expect(state.tokens.issued).toEqual([]);
  });

  it("live updates not configured -> 503", async () => {
    state.configured = false;
    expect((await open(COORD)).status).toBe(503);
  });

  it.each([OWNER, COORD, ASSESSOR])("staff can open the stream (%#)", async (who) => {
    const res = await open(who);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const reader = await readUntilLive(res);
    expect(state.source.subscribed).toBe(1);
    expect(state.tokens.issued).toHaveLength(1);
    await reader.cancel();
    expect(deps.openStreamCount(who.id)).toBe(0);
    expect(state.tokens.revoked).toEqual(state.tokens.issued);
    expect(state.source.unsubscribed).toBe(1);
  });

  it("3 per user: the 4th -> 429; closing one frees its slot", async () => {
    const readers = [];
    for (let i = 0; i < 3; i++) readers.push(await readUntilLive(await open(COORD)));
    expect(deps.openStreamCount(COORD.id)).toBe(3);
    expect((await open(COORD)).status).toBe(429);
    const owner = await open(OWNER); // other users are not affected
    expect(owner.status).toBe(200);
    await owner.body!.cancel();
    await readers.pop()!.cancel();
    const again = await open(COORD);
    expect(again.status).toBe(200);
    readers.push(await readUntilLive(again));
    for (const r of readers) await r.cancel();
    expect(await waitFor(() => deps.openStreamCount(COORD.id) === 0)).toBe(true);
    expect(await waitFor(() => deps.openStreamCount() === 0)).toBe(true);
  });

  it("per-process limit -> 429 for everyone once full", async () => {
    state.limits = { perUser: 3, perProcess: 2 };
    const a = await readUntilLive(await open(COORD));
    const b = await readUntilLive(await open(OWNER));
    expect((await open(ASSESSOR)).status).toBe(429);
    await a.cancel();
    await b.cancel();
    expect(deps.openStreamCount()).toBe(0);
  });

  // ------------------------------------------------------------------ the 60 s re-check

  it("re-checks Cognito with the session's access token (and keeps streaming while valid)", async () => {
    const res = await open(COORD);
    const reader = await readUntilLive(res);
    expect(await waitFor(() => state.cognitoCalls.length >= 2)).toBe(true);
    expect(state.cognitoCalls.every((t) => t === SECRET_ACCESS_TOKEN)).toBe(true);
    expect(state.tokens.revoked).toEqual([]); // still open
    await reader.cancel();
  });

  it("Cognito rejects the token (signed out elsewhere) -> 'session-revoked'", async () => {
    const res = await open(COORD);
    state.cognito = "revoked";
    const { reason, text } = await readUntilEnd(res);
    expect(reason).toBe("session-revoked");
    expect(text).not.toContain(SECRET_ACCESS_TOKEN);
  });

  it("Cognito unreachable / unexpected -> 'revalidation-unavailable' (fail closed)", async () => {
    const res = await open(COORD);
    state.cognito = "unavailable";
    expect((await readUntilEnd(res)).reason).toBe("revalidation-unavailable");
  });

  it("access token expires during the stream -> 'session-expired' (Cognito not even asked)", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const res = await open(COORD, { accessTokenExpiresAt: nowSeconds + 2 });
    expect(res.status).toBe(200);
    state.cognitoCalls = [];
    const { reason } = await readUntilEnd(res, 5_000);
    expect(reason).toBe("session-expired");
  });

  it("role changed to learner -> 'access-revoked'", async () => {
    const res = await open(DEMOTED);
    const reader = await readUntilLive(res);
    await admin.query(
      "UPDATE memberships SET role = 'learner' WHERE organization_id = $1 AND user_id = $2",
      [A.id, DEMOTED.id],
    );
    reader.releaseLock();
    expect((await readUntilEnd(res)).reason).toBe("access-revoked");
    expect(await waitFor(() => deps.openStreamCount(DEMOTED.id) === 0)).toBe(true);
  });

  it("removed from the organization -> 'access-revoked'", async () => {
    const res = await open(REMOVED);
    const reader = await readUntilLive(res);
    await admin.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
      A.id,
      REMOVED.id,
    ]);
    reader.releaseLock();
    expect((await readUntilEnd(res)).reason).toBe("access-revoked");
  });

  it("organization suspended -> 'access-revoked'", async () => {
    const res = await open(S_COORD, { slug: S.slug, cohortId: S.cohort });
    expect(res.status).toBe(200);
    const reader = await readUntilLive(res);
    await admin.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [S.id]);
    reader.releaseLock();
    expect((await readUntilEnd(res)).reason).toBe("access-revoked");
  });

  it("after any end: token revoked, unsubscribed, slot released", async () => {
    const res = await open(COORD);
    state.cognito = "revoked";
    await readUntilEnd(res);
    expect(await waitFor(() => deps.openStreamCount(COORD.id) === 0)).toBe(true);
    expect(state.source.unsubscribed).toBe(1);
    expect(state.tokens.revoked).toEqual(state.tokens.issued);
    expect(state.tokens.issued).toHaveLength(1);
  });

  it("forwards a snapshot for this cohort to the browser", async () => {
    const res = await open(COORD);
    const reader = await readUntilLive(res);
    const snap: ProgressSnapshot = {
      orgId: A.id,
      cohortId: A.cohort,
      revision: 7,
      computedAt: "2026-12-01T10:00:00.000Z",
      summary: {
        activeLearners: 0,
        completedLearners: 0,
        withdrawnLearners: 0,
        requirementsConfigured: false,
        averagePercent: null,
        allRequirementsMet: 0,
        approvedMinutes: 0,
        pendingMinutes: 0,
      },
      learners: [],
    };
    state.source.listeners[0](snap);
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("event: snapshot");
    expect(text).toContain('"revision":7');
    await reader.cancel();
  });
});
