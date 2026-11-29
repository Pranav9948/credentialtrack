import { randomUUID } from "node:crypto";
import net from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Connection management against the real TEST database (Step 6.4).
 *
 * Safety: every pool/client here is temporary, connects ONLY to credentialtrack_test (checked),
 * is closed in `finally`, and has its own application_name. The dropped-connection tests
 * terminate only a backend that was created by their own temporary pool (matched by pid,
 * application_name AND database). The app role gets no extra privileges; terminating is done
 * by the test database's fixture superuser.
 */
describe.skipIf(!hasTestDatabase)("database connection management (real test database)", () => {
  let client: typeof import("@/server/db/client");
  let health: typeof import("@/server/db/health");
  let errors: typeof import("@/server/errors");
  let logs: typeof import("@/server/log/logger");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 8);
  const appName = (label: string) => `ct-test-${label}-${run}`;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 5_000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (await condition()) return true;
      await sleep(50);
    }
    return false;
  }
  /** Backends of this test DB with the given application_name (read as fixture superuser). */
  const backends = async (name: string) =>
    (
      await admin.query(
        "SELECT pid FROM pg_stat_activity WHERE datname = 'credentialtrack_test' AND application_name = $1",
        [name],
      )
    ).rows.map((r) => r.pid as number);

  /** A temporary pool built from the REAL settings, pointed at the test database. */
  const testPool = (label: string, overrides: pg.PoolConfig = {}) =>
    client.createPool({
      ...client.poolConfig({
        connectionString: TEST_DB.app,
        max: 2,
        applicationName: appName(label),
      }),
      ...overrides,
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    client = await import("@/server/db/client");
    health = await import("@/server/db/health");
    errors = await import("@/server/errors");
    logs = await import("@/server/log/logger");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    const { rows } = await admin.query("SELECT current_database() AS db");
    expect(rows[0].db).toBe("credentialtrack_test"); // never the development database
    expect(new URL(TEST_DB.app!).pathname).toBe("/credentialtrack_test");
  });

  afterAll(async () => {
    await admin.end();
  });

  // ------------------------------------------------------------------------ settings

  it("connections really get the 10 s statement and 15 s idle-in-transaction timeouts", async () => {
    const pool = testPool("settings");
    try {
      const show = async (setting: string) =>
        (await pool.query(`SHOW ${setting}`)).rows[0][setting] as string;
      expect(await show("statement_timeout")).toBe("10s");
      expect(await show("idle_in_transaction_session_timeout")).toBe("15s");
      expect(await show("application_name")).toBe(appName("settings"));
      expect((await pool.query("SELECT current_user AS u")).rows[0].u).toBe("credentialtrack_app");
    } finally {
      await pool.end();
    }
  });

  // ------------------------------------------------------------------------ timeouts

  it("a statement over the limit is cancelled by PostgreSQL (57014 -> 500), and the pool recovers", async () => {
    const pool = testPool("stmt", { statement_timeout: 200 });
    try {
      const started = Date.now();
      const error = await pool.query("SELECT pg_sleep(3)").catch((e: unknown) => e);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(errors.databaseErrorCode(error)).toBe("57014");
      expect(errors.toErrorResponse(error, "req-timeout-1")).toEqual({
        status: 500,
        body: {
          error: {
            code: "INTERNAL",
            message: "The request took too long. Please try again.",
            requestId: "req-timeout-1",
          },
        },
      });
      expect((await pool.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it("a transaction left open is ended by PostgreSQL without crashing the process", async () => {
    const pool = testPool("idletx", { idle_in_transaction_session_timeout: 300 });
    try {
      const { lines } = await logs.captureLogs(async () => {
        const conn = await pool.connect(); // checked out: pg-pool's own listener is removed
        try {
          await conn.query("BEGIN");
          await conn.query("SELECT 1");
          // Stay idle past the limit (any query would reset PostgreSQL's idle timer). PostgreSQL
          // ends the session and pg emits 'error' on this CHECKED-OUT connection - without our
          // listener, Node.js would treat that as an uncaught error and exit.
          // (No test listener is added to the connection: it would hide a missing app listener.)
          await sleep(900);
          expect(await waitFor(async () => (await backends(appName("idletx"))).length === 0)).toBe(
            true,
          );
          await sleep(100); // let pg process the closed socket
          // The transaction is gone: the next query on this connection fails cleanly.
          await expect(conn.query("SELECT 1")).rejects.toThrow();
        } finally {
          conn.release(true); // discard the broken connection
        }
        expect((await pool.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
      });
      const lost = lines.filter((l) => l.msg === "Database connection lost");
      expect(lost).toHaveLength(1);
      expect(lost[0]).toMatchObject({ level: "warn", applicationName: appName("idletx") });
      expect(JSON.stringify(lines)).not.toContain(new URL(TEST_DB.app!).password);
    } finally {
      await pool.end();
    }
  });

  it("an idle pooled connection killed by the server is replaced, without crashing", async () => {
    const name = appName("dropped");
    const pool = testPool("dropped");
    try {
      const conn = await pool.connect();
      const pid = (await conn.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      conn.release(); // back in the pool, idle
      // Only OUR backend: same pid, our application_name, the test database.
      expect(await backends(name)).toEqual([pid]);

      const { lines } = await logs.captureLogs(async () => {
        const { rows } = await admin.query(
          `SELECT pg_terminate_backend(pid) AS done FROM pg_stat_activity
            WHERE pid = $1 AND application_name = $2 AND datname = 'credentialtrack_test'`,
          [pid, name],
        );
        expect(rows).toEqual([{ done: true }]);
        expect(await waitFor(() => pool.idleCount === 0)).toBe(true); // discarded by pg-pool
      });
      expect(lines.filter((l) => l.msg === "Database connection lost")).toHaveLength(1);

      const next = (await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      expect(next).not.toBe(pid);
    } finally {
      await pool.end();
    }
  });

  // ----------------------------------------------------------------------- readiness

  it("readiness probe: ok against the real test database, and leaves no connection behind", async () => {
    const name = appName("probe-ok");
    const result = await health.probeDatabase({
      connectionString: TEST_DB.app,
      applicationName: name,
    });
    expect(result).toMatchObject({ ok: true });
    expect(await waitFor(async () => (await backends(name)).length === 0)).toBe(true);
  });

  it("repeated timed-out probes never exhaust the app pool, and leave no backends running", async () => {
    const name = appName("probe-slow");
    const pool = testPool("probe-pool"); // max 2
    try {
      await pool.query("SELECT 1"); // warm one connection
      // 12 probes (6x the pool size), each running a 5 s query with a 300 ms limit.
      for (let round = 0; round < 3; round++) {
        const started = Date.now();
        const results = await Promise.all(
          Array.from({ length: 4 }, () =>
            health.probeDatabase({
              connectionString: TEST_DB.app,
              applicationName: name,
              timeoutMs: 300,
              sql: "SELECT pg_sleep(5)",
            }),
          ),
        );
        expect(results.every((r) => !r.ok && r.reason === "timeout")).toBe(true);
        expect(Date.now() - started).toBeLessThan(1_500); // real limit, not 5 s
      }
      // The app pool was never used by the probes: still instantly usable, nothing waiting.
      const started = Date.now();
      await Promise.all([pool.query("SELECT 1"), pool.query("SELECT 1"), pool.query("SELECT 1")]);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(pool.totalCount).toBeLessThanOrEqual(2);
      expect(pool.waitingCount).toBe(0);
      // PostgreSQL cancelled every slow probe query; all probe connections are gone.
      expect(await waitFor(async () => (await backends(name)).length === 0, 3_000)).toBe(true);
    } finally {
      await pool.end();
    }
  });

  it("unreachable database: unavailable within the limit, no credentials in the result", async () => {
    // A port nobody listens on (opened, then closed again).
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const url = `postgres://credentialtrack_app:synthetic-secret-pw@127.0.0.1:${port}/credentialtrack_test`;
    const started = Date.now();
    const result = await health.probeDatabase({ connectionString: url, timeoutMs: 2_000 });
    expect(Date.now() - started).toBeLessThan(2_700);
    expect(result.ok).toBe(false);
    // Windows retries refused localhost connections for ~2 s, so either outcome is valid.
    expect(["timeout", "error"]).toContain(!result.ok && result.reason);
    expect(JSON.stringify(result)).not.toMatch(
      /synthetic-secret-pw|credentialtrack_app|127\.0\.0\.1/,
    );
  });

  it("a server that accepts but never answers: probe times out and closes its socket", async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      // Like a stuck database: reads what it receives but never answers. (A socket that is not
      // read would never notice the client closing it.)
      socket.resume();
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as net.AddressInfo;
    const url = `postgres://credentialtrack_app:synthetic-secret-pw@127.0.0.1:${port}/credentialtrack_test`;
    try {
      for (let i = 0; i < 5; i++) {
        const started = Date.now();
        const result = await health.probeDatabase({ connectionString: url, timeoutMs: 400 });
        const took = Date.now() - started;
        expect(result).toMatchObject({ ok: false, reason: "timeout" });
        expect(took).toBeGreaterThanOrEqual(350);
        expect(took).toBeLessThan(1_200);
      }
      // Every probe connection was really closed (no leaked sockets).
      expect(await waitFor(() => sockets.size === 0, 2_000)).toBe(true);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  // ------------------------------------------------------------------------- cleanup

  it("closeDb closes the app pool, is safe twice, and getDb opens a fresh pool afterwards", async () => {
    try {
      const first = client.getDb().$client;
      expect((await first.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
      await client.closeDb();
      expect(first.ended).toBe(true);
      await client.closeDb(); // second call: no error
      const second = client.getDb().$client;
      expect(second).not.toBe(first);
      expect((await second.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
    } finally {
      await client.closeDb();
    }
  });
});
