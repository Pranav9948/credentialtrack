import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "../helpers";

/**
 * GET /api/health/ready with a broken configuration - the REAL readiness check (no mocks):
 * an invalid DATABASE_URL must still give a plain 503, never an error page or error text.
 */
const saved = { ...process.env };

beforeEach(() => vi.resetModules());
afterEach(() => {
  process.env = { ...saved };
});

describe("GET /api/health/ready with an invalid DATABASE_URL", () => {
  it.each([
    ["missing", undefined],
    [
      "owner role",
      "postgres://credentialtrack_owner:synthetic-secret-pw@localhost:5433/credentialtrack",
    ],
    ["not a postgres URL", "https://example.com/db"],
  ])("%s -> plain 503; details only in the log, no secrets anywhere", async (_label, url) => {
    if (url === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = url;
    const { GET } = await import("@/app/api/health/ready/route");
    const { captureLogs } = await import("@/server/log/logger");

    const {
      result: res,
      lines,
      text,
    } = await captureLogs(() => GET(makeRequest("/api/health/ready")));

    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"status":"unavailable","checks":{"database":"unavailable"}}');
    expect(lines.map((l) => l.msg)).toEqual([
      "Invalid DATABASE_URL",
      "Readiness check could not run",
      "Readiness check failed: database unavailable",
    ]);
    expect(text).not.toContain("synthetic-secret-pw");
  });
});
