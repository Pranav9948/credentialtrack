import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Pool settings and DATABASE_POOL_MAX validation (Step 6.4). No database needed. */
const saved = { ...process.env };
const URL = "postgres://credentialtrack_app:synthetic-pw@localhost:5433/credentialtrack_test";

beforeEach(() => {
  vi.resetModules();
  process.env.DATABASE_URL = URL;
});

afterEach(() => {
  process.env = { ...saved };
});

describe("DATABASE_POOL_MAX", () => {
  it.each([
    [undefined, 10],
    ["", 10],
    ["  ", 10],
    ["1", 1],
    ["25", 25],
    ["50", 50],
  ])("%j -> %i", async (value, expected) => {
    if (value === undefined) delete process.env.DATABASE_POOL_MAX;
    else process.env.DATABASE_POOL_MAX = value;
    const { getDatabasePoolMax } = await import("@/server/env");
    expect(getDatabasePoolMax()).toBe(expected);
  });

  it.each(["0", "51", "-1", "abc", "2.5", "1e2", "10 connections"])(
    "rejects %j and never logs the value",
    async (value) => {
      process.env.DATABASE_POOL_MAX = value;
      const { getDatabasePoolMax } = await import("@/server/env");
      const { captureLogs } = await import("@/server/log/logger");
      const { lines, text } = await captureLogs(() => {
        expect(() => getDatabasePoolMax()).toThrow(
          /DATABASE_POOL_MAX: use a whole number from 1 to 50/,
        );
      });
      expect(lines).toHaveLength(1);
      expect(lines[0].msg).toBe("Invalid DATABASE_POOL_MAX");
      // The message names the rule; the invalid value itself is not echoed.
      if (value.length > 1) expect(text).not.toContain(`"${value}"`);
    },
  );
});

describe("poolConfig", () => {
  it("uses the app URL, the pool size and safe timeouts", async () => {
    process.env.DATABASE_POOL_MAX = "7";
    const { poolConfig } = await import("@/server/db/client");
    expect(poolConfig()).toEqual({
      connectionString: URL,
      max: 7,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      application_name: "credentialtrack-app",
      statement_timeout: 10_000,
      idle_in_transaction_session_timeout: 15_000,
    });
  });

  it("defaults to 10 connections", async () => {
    delete process.env.DATABASE_POOL_MAX;
    const { poolConfig } = await import("@/server/db/client");
    expect(poolConfig().max).toBe(10);
  });

  it("refuses the owner role even when building a pool", async () => {
    process.env.DATABASE_URL = "postgres://credentialtrack_owner:x@localhost:5433/credentialtrack";
    const { poolConfig } = await import("@/server/db/client");
    expect(() => poolConfig()).toThrow(/Invalid DATABASE_URL/);
  });
});

describe("createPool / closeDb", () => {
  it("attaches error listeners to the pool and to every connection", async () => {
    const { createPool, poolConfig } = await import("@/server/db/client");
    const pool = createPool(poolConfig());
    try {
      expect(pool.listenerCount("error")).toBe(1);
      expect(pool.listenerCount("connect")).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it("closeDb is safe without a pool and when called twice", async () => {
    const { closeDb } = await import("@/server/db/client");
    await expect(closeDb()).resolves.toBeUndefined();
    await expect(closeDb()).resolves.toBeUndefined();
  });
});
