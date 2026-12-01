import { afterEach, describe, expect, it, vi } from "vitest";
import { getConvexConfig } from "@/server/realtime/convex";

/**
 * Stage 8.9: live progress is configured ONLY by server-side variables. Missing or invalid ->
 * off (publishing does nothing, the stream route answers 503). Nothing is contacted here.
 */
const SECRET = "x".repeat(32);

describe("getConvexConfig", () => {
  it.each<[string, Record<string, string | undefined>]>([
    ["nothing set", {}],
    ["no secret", { CONVEX_URL: "https://example.convex.cloud" }],
    [
      "secret too short",
      { CONVEX_URL: "https://example.convex.cloud", CONVEX_SYNC_SECRET: "short" },
    ],
    ["no URL", { CONVEX_SYNC_SECRET: SECRET }],
    ["not http(s)", { CONVEX_URL: "ftp://example", CONVEX_SYNC_SECRET: SECRET }],
  ])("%s -> off", (_label, env) => {
    expect(getConvexConfig(env as NodeJS.ProcessEnv)).toBeNull();
  });

  it("valid -> url and secret", () => {
    expect(
      getConvexConfig({
        CONVEX_URL: " http://127.0.0.1:3210 ",
        CONVEX_SYNC_SECRET: SECRET,
      } as unknown as NodeJS.ProcessEnv),
    ).toEqual({ url: "http://127.0.0.1:3210", secret: SECRET });
  });

  it("ignores a NEXT_PUBLIC_ URL (browser-visible variables are never used)", () => {
    expect(
      getConvexConfig({
        NEXT_PUBLIC_CONVEX_URL: "https://example.convex.cloud",
        CONVEX_SYNC_SECRET: SECRET,
      } as unknown as NodeJS.ProcessEnv),
    ).toBeNull();
  });
});

describe("getSnapshotTransport builds itself from the environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("not configured -> null (publishing off)", async () => {
    vi.stubEnv("CONVEX_URL", "");
    vi.stubEnv("CONVEX_SYNC_SECRET", "");
    vi.resetModules();
    const { getSnapshotTransport } = await import("@/server/realtime/transport");
    expect(getSnapshotTransport()).toBeNull();
  });

  it("configured -> the Convex transport (created lazily, no network call)", async () => {
    vi.stubEnv("CONVEX_URL", "http://127.0.0.1:3210");
    vi.stubEnv("CONVEX_SYNC_SECRET", SECRET);
    vi.resetModules();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { getSnapshotTransport, setSnapshotTransport } =
      await import("@/server/realtime/transport");
    expect(getSnapshotTransport()?.name).toBe("convex");
    expect(fetchSpy).not.toHaveBeenCalled();
    setSnapshotTransport(null); // tests can still switch it off
    expect(getSnapshotTransport()).toBeNull();
  });
});
