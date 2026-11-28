import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const saved = process.env.DATABASE_URL;

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  if (saved === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = saved;
});

async function load(url: string | undefined) {
  if (url === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = url;
  return (await import("@/server/env")).getDatabaseUrl;
}

describe("getDatabaseUrl (runtime database role guard)", () => {
  it("accepts the restricted app role", async () => {
    const url = "postgres://credentialtrack_app:pw@localhost:5433/credentialtrack";
    expect((await load(url))()).toBe(url);
  });

  it.each([
    ["the migration owner", "postgres://credentialtrack_owner:pw@localhost:5433/credentialtrack"],
    ["the postgres superuser", "postgres://postgres:pw@localhost:5433/postgres"],
    ["the RDS admin", "postgresql://rdsadmin:pw@db.example.com:5432/credentialtrack"],
  ])("refuses %s", async (_label, url) => {
    const getDatabaseUrl = await load(url);
    expect(() => getDatabaseUrl()).toThrow(/Invalid DATABASE_URL/);
  });

  it("refuses a missing or non-postgres URL", async () => {
    expect(await load(undefined).then((fn) => () => fn())).toThrow(/Invalid DATABASE_URL/);
    expect(await load("mysql://u:p@localhost/db").then((fn) => () => fn())).toThrow();
  });

  it("logs the refusal but never the password", async () => {
    const getDatabaseUrl = await load(
      "postgres://credentialtrack_owner:super-secret-pw@localhost/db",
    );
    const { captureLogs } = await import("@/server/log/logger");
    const { lines, text } = await captureLogs(() => {
      expect(() => getDatabaseUrl()).toThrow();
    });
    expect(lines).toEqual([
      expect.objectContaining({ level: "error", msg: "Invalid DATABASE_URL" }),
    ]);
    expect(text).not.toContain("super-secret-pw");
  });
});
