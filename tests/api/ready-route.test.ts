import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/health/ready/route";
import { checkDatabaseReadiness, createReadinessCheck, type ProbeResult } from "@/server/db/health";
import { captureLogs } from "@/server/log/logger";
import { makeRequest } from "../helpers";

vi.mock("@/server/db/health", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/health")>()),
  checkDatabaseReadiness: vi.fn(),
}));

beforeEach(() => vi.mocked(checkDatabaseReadiness).mockReset());

const get = () =>
  GET(makeRequest("/api/health/ready", { headers: { "x-request-id": "ready-test-0001" } }));

describe("GET /api/health/ready", () => {
  it("200 when the database is ready, with no details", async () => {
    vi.mocked(checkDatabaseReadiness).mockResolvedValue({ ok: true, durationMs: 3 });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready", checks: { database: "ok" } });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-request-id")).toBe("ready-test-0001");
  });

  it.each<Extract<ProbeResult, { ok: false }>>([
    { ok: false, durationMs: 2001, reason: "timeout" },
    { ok: false, durationMs: 4, reason: "error", code: "ECONNREFUSED" },
    { ok: false, durationMs: 9, reason: "error", code: "28P01" },
  ])(
    "503 when unavailable ($reason $code): body has no details, log has the reason",
    async (result) => {
      vi.mocked(checkDatabaseReadiness).mockResolvedValue(result);
      const { result: res, lines } = await captureLogs(() => get());
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body).toEqual({ status: "unavailable", checks: { database: "unavailable" } });
      expect(JSON.stringify(body)).not.toMatch(/timeout|ECONN|28P01|ms|host|user/i);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(lines).toEqual([
        expect.objectContaining({
          level: "warn",
          requestId: "ready-test-0001",
          route: "/api/health/ready",
          reason: result.reason,
          durationMs: result.durationMs,
        }),
      ]);
    },
  );
});

describe("createReadinessCheck (one probe at a time)", () => {
  it("20 simultaneous requests share one probe; the next request runs a new one", async () => {
    let release!: (r: ProbeResult) => void;
    const probe = vi.fn(
      () =>
        new Promise<ProbeResult>((resolve) => {
          release = resolve;
        }),
    );
    const check = createReadinessCheck(probe);
    const all = Promise.all(Array.from({ length: 20 }, () => check()));
    expect(probe).toHaveBeenCalledTimes(1);
    release({ ok: true, durationMs: 1 });
    expect(await all).toHaveLength(20);

    const next = check();
    expect(probe).toHaveBeenCalledTimes(2);
    release({ ok: false, durationMs: 1, reason: "timeout" });
    expect(await next).toMatchObject({ ok: false });
  });

  it("a failed probe is not cached: the next request probes again", async () => {
    const probe = vi
      .fn<() => Promise<ProbeResult>>()
      .mockRejectedValueOnce(new Error("unexpected"))
      .mockResolvedValueOnce({ ok: true, durationMs: 1 });
    const check = createReadinessCheck(probe);
    await expect(check()).rejects.toThrow("unexpected");
    await expect(check()).resolves.toMatchObject({ ok: true });
  });
});
