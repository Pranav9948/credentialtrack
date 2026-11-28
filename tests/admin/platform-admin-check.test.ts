import { describe, expect, it, vi } from "vitest";
import { makeSession, now } from "../helpers";

vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));

const ADMIN = {
  id: "00000000-0000-4000-8000-0000000000c1",
  sub: "s",
  email: "pat@x.example",
  name: "Pat",
};

describe("evaluatePlatformAdmin / requirePlatformAdmin", () => {
  const getSession = vi.fn();

  async function load() {
    vi.resetModules();
    vi.doMock("@/server/auth/current-user", () => ({ getSession: () => getSession() }));
    vi.doMock("@/server/db/context", () => ({ withDbContext: vi.fn() }));
    return import("@/server/authz/platform-admin");
  }

  const session = (dbUserId?: string, overrides = {}) =>
    makeSession({ user: { sub: "s", email: "e@x.example", name: "N", dbUserId }, ...overrides });

  it("asks the database (by user id) and lets only real admins in", async () => {
    const { evaluatePlatformAdmin } = await load();
    const lookup = vi.fn().mockResolvedValue(true);
    expect(await evaluatePlatformAdmin(session(ADMIN.id), lookup)).toMatchObject({
      status: "ok",
      user: { id: ADMIN.id },
    });
    expect(lookup).toHaveBeenCalledWith(ADMIN.id);
    expect(
      await evaluatePlatformAdmin(session(ADMIN.id), vi.fn().mockResolvedValue(false)),
    ).toEqual({ status: "not-admin" });
  });

  it("never trusts anything in the session as an admin claim", async () => {
    const { evaluatePlatformAdmin } = await load();
    const sneaky = {
      ...session(ADMIN.id),
      user: { ...session(ADMIN.id).user, isPlatformAdmin: true, role: "platform_admin" },
    };
    expect(await evaluatePlatformAdmin(sneaky, vi.fn().mockResolvedValue(false))).toEqual({
      status: "not-admin",
    });
  });

  it("signed-out, expired and old sessions are not admins (no database lookup)", async () => {
    const { evaluatePlatformAdmin } = await load();
    const lookup = vi.fn();
    expect(await evaluatePlatformAdmin(null, lookup)).toEqual({ status: "unauthenticated" });
    expect(
      await evaluatePlatformAdmin(session(ADMIN.id, { accessTokenExpiresAt: now() - 1 }), lookup),
    ).toEqual({ status: "unauthenticated" });
    expect(await evaluatePlatformAdmin(session(undefined), lookup)).toEqual({
      status: "stale-session",
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("requirePlatformAdmin: non-admins get a 404 (the admin area is not advertised)", async () => {
    const mod = await load();
    const ctx = await import("@/server/db/context");
    vi.mocked(ctx.withDbContext).mockResolvedValue([{ isPlatformAdmin: false }]);
    getSession.mockResolvedValue(session(ADMIN.id));
    await expect(mod.requirePlatformAdmin()).rejects.toThrow("NOT_FOUND");
  });

  it("requirePlatformAdmin: signed-out users go to sign-in, back to /admin", async () => {
    const mod = await load();
    getSession.mockResolvedValue(null);
    await expect(mod.requirePlatformAdmin("/admin/orgs/x")).rejects.toThrow(
      "REDIRECT:/auth/login?returnTo=%2Fadmin%2Forgs%2Fx",
    );
  });

  it("requirePlatformAdmin: admins get through", async () => {
    const mod = await load();
    const ctx = await import("@/server/db/context");
    vi.mocked(ctx.withDbContext).mockResolvedValue([{ isPlatformAdmin: true }]);
    getSession.mockResolvedValue(session(ADMIN.id));
    await expect(mod.requirePlatformAdmin()).resolves.toMatchObject({ user: { id: ADMIN.id } });
  });
});
