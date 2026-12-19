import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
  TEST_DB,
  UnsafeTestDatabaseError,
  assertSafeTestTarget,
  assertTestDatabaseConfig,
  hasTestDatabase,
  verifyTestConnection,
} from "./test-db";

/**
 * The guard that keeps destructive test setup (migrate, TRUNCATE, seed, DELETE) on
 * credentialtrack_test only. Connection strings below are synthetic; nothing here connects
 * except the last block, which only runs SELECT current_database().
 */
const PW = "synthetic-guard-pw";
const url = (host: string, db = "credentialtrack_test", extra = "") =>
  `postgres://credentialtrack_owner:${PW}@${host}/${db}${extra}`;

const refused = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(UnsafeTestDatabaseError);
    expect(String((error as Error).message)).not.toContain(PW);
    expect(String((error as Error).message)).not.toContain("credentialtrack_owner");
    return;
  }
  throw new Error("expected the guard to refuse");
};

describe("test database guard: static checks", () => {
  const savedHost = process.env.PGHOST;
  const savedDb = process.env.PGDATABASE;
  afterEach(() => {
    if (savedHost === undefined) delete process.env.PGHOST;
    else process.env.PGHOST = savedHost;
    if (savedDb === undefined) delete process.env.PGDATABASE;
    else process.env.PGDATABASE = savedDb;
  });

  it("accepts the local and CI test database settings", () => {
    for (const ok of [
      url("localhost:5433"), // local Docker
      url("127.0.0.1:5433"),
      url("[::1]:5433"),
      url("localhost:5432"), // CI service container (.github/workflows/ci.yml)
      url("LOCALHOST:5433"),
      url("localhost:5433", "credentialtrack_test", "?options=-c%20role%3Dcredentialtrack_app"),
    ]) {
      expect(() => assertSafeTestTarget(ok, "X")).not.toThrow();
    }
  });

  it("refuses any other database name", () => {
    for (const db of [
      "credentialtrack",
      "postgres",
      "credentialtrack_test2",
      "CREDENTIALTRACK_TEST",
    ]) {
      refused(() => assertSafeTestTarget(url("localhost:5433", db), "X"));
    }
    refused(() =>
      assertSafeTestTarget(url("localhost:5433", "credentialtrack_stage136_browser"), "X"),
    );
  });

  it("refuses hosts that are not loopback, including look-alike names", () => {
    for (const host of [
      "db.example.com",
      "10.0.0.5",
      "localhost.evil.example",
      "evil-localhost",
      "127.0.0.1.nip.io",
      "credentialtrack.abcdef.eu-west-2.rds.amazonaws.com",
      "0.0.0.0",
    ]) {
      refused(() => assertSafeTestTarget(url(`${host}:5432`), "X"));
    }
  });

  it("uses the host the driver would really use (?host= override, PGHOST fallback)", () => {
    refused(() =>
      assertSafeTestTarget(
        url("localhost:5433", "credentialtrack_test", "?host=db.example.com"),
        "X",
      ),
    );
    refused(() =>
      assertSafeTestTarget(url("localhost:5433", "credentialtrack_test", "?host=/var/run"), "X"),
    );
    process.env.PGHOST = "db.example.com";
    refused(() => assertSafeTestTarget(`postgres://u:${PW}@/credentialtrack_test`, "X"));
  });

  it("uses the database the driver would really use (PGDATABASE / default fallback)", () => {
    process.env.PGDATABASE = "credentialtrack";
    refused(() => assertSafeTestTarget(`postgres://u:${PW}@localhost:5433`, "X"));
    delete process.env.PGDATABASE;
    refused(() => assertSafeTestTarget(`postgres://u:${PW}@localhost:5433/`, "X"));
  });

  it("fails closed on missing or unreadable configuration", () => {
    refused(() => assertSafeTestTarget(undefined, "X"));
    refused(() => assertSafeTestTarget("", "X"));
    refused(() => assertSafeTestTarget(`not a url ${PW}`, "X"));
  });

  it("checks every setting that is set, even when the rest is missing", () => {
    expect(() =>
      assertTestDatabaseConfig({ app: undefined, admin: undefined, migration: undefined }),
    ).not.toThrow();
    refused(() =>
      assertTestDatabaseConfig({
        app: undefined,
        admin: url("localhost:5433", "credentialtrack"),
        migration: undefined,
      }),
    );
    refused(() =>
      assertTestDatabaseConfig({
        app: url("localhost:5433"),
        admin: url("localhost:5433"),
        migration: url("db.example.com:5432"),
      }),
    );
    expect(() =>
      assertTestDatabaseConfig({
        app: url("localhost:5433"),
        admin: url("127.0.0.1:5433"),
        migration: url("localhost:5433"),
      }),
    ).not.toThrow();
  });
});

describe("test database guard: runtime check", () => {
  const fake = (result: () => Promise<{ rows: { db?: string }[] }>) =>
    ({ query: result }) as unknown as Pick<pg.ClientBase, "query">;

  it("accepts only a connection that reports credentialtrack_test", async () => {
    await expect(
      verifyTestConnection(
        fake(async () => ({ rows: [{ db: "credentialtrack_test" }] })),
        "X",
      ),
    ).resolves.toBeUndefined();
    for (const rows of [[{ db: "credentialtrack" }], [{ db: "postgres" }], [{}], []]) {
      await expect(
        verifyTestConnection(
          fake(async () => ({ rows })),
          "X",
        ),
      ).rejects.toBeInstanceOf(UnsafeTestDatabaseError);
    }
  });

  it("fails closed when the database name cannot be read", async () => {
    await expect(
      verifyTestConnection(
        fake(async () => {
          throw new Error("connection lost");
        }),
        "X",
      ),
    ).rejects.toBeInstanceOf(UnsafeTestDatabaseError);
  });
});

describe.skipIf(!hasTestDatabase)("test database guard: configured connections", () => {
  it("every configured connection passes both checks (read-only)", async () => {
    assertTestDatabaseConfig();
    for (const [value, label] of [
      [TEST_DB.app, "app"],
      [TEST_DB.admin, "admin"],
      [TEST_DB.migration, "migration"],
    ] as const) {
      const client = new pg.Client({ connectionString: value });
      await client.connect();
      try {
        await verifyTestConnection(client, label);
      } finally {
        await client.end();
      }
    }
  });
});
