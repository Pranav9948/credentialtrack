import { beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE } from "@/server/auth/cookies";
import { sealSession } from "@/server/auth/session";
import { makeJar, makeSession, now } from "../helpers";

const jar = makeJar();
vi.mock("next/headers", () => ({ cookies: async () => jar }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));

beforeEach(() => {
  jar.store.clear();
  vi.resetModules();
});

const load = () => import("@/server/auth/current-user");

describe("requireSession (second lock in pages and actions)", () => {
  it("returns the session when valid", async () => {
    jar.store.set(SESSION_COOKIE, await sealSession(makeSession()));
    const { requireSession } = await load();
    expect((await requireSession("/dashboard")).user.email).toBe("test.learner@example.com");
  });

  it("redirects to sign in when there is no session", async () => {
    const { requireSession } = await load();
    await expect(requireSession("/profile?tab=1")).rejects.toThrow(
      "REDIRECT:/auth/login?returnTo=%2Fprofile%3Ftab%3D1",
    );
  });

  it("redirects when the access token has expired", async () => {
    jar.store.set(
      SESSION_COOKIE,
      await sealSession(makeSession({ accessTokenExpiresAt: now() - 1 })),
    );
    const { requireSession } = await load();
    await expect(requireSession("/dashboard")).rejects.toThrow(/REDIRECT:\/auth\/login/);
  });

  it("getCurrentUser exposes only display details, never tokens", async () => {
    jar.store.set(SESSION_COOKIE, await sealSession(makeSession()));
    const { getCurrentUser } = await load();
    const user = await getCurrentUser();
    expect(user).toEqual({
      sub: "00000000-test-4000-8000-000000000001",
      email: "test.learner@example.com",
      name: "Test Learner",
    });
    expect(JSON.stringify(user)).not.toContain("token");
  });
});
