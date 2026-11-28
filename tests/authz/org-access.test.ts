import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MembershipLookup } from "@/server/authz/org-access";
import { makeSession, now } from "../helpers";

const getSession = vi.fn();
vi.mock("@/server/auth/current-user", () => ({ getSession: () => getSession() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));
vi.mock("@/server/db/context", () => ({ withDbContext: vi.fn() }));

const DB_USER = "00000000-0000-4000-8000-0000000000a2";
const NW = {
  id: "00000000-0000-4000-8000-000000001001",
  slug: "northwind",
  name: "Northwind Training",
};

const session = (overrides = {}) =>
  makeSession({
    user: { sub: "sub-priya", email: "priya@northwind.example", name: "Priya", dbUserId: DB_USER },
    ...overrides,
  });

const member = (role: string, status: "active" | "suspended" = "active"): MembershipLookup => ({
  org: { ...NW, status },
  role,
});

async function load() {
  const mod = await import("@/server/authz/org-access");
  return mod;
}

beforeEach(() => {
  vi.resetModules();
  getSession.mockReset();
});

describe("evaluateOrgAccess (authorization decision)", () => {
  it("returns user, organization and role only when everything passes", async () => {
    const { evaluateOrgAccess } = await load();
    const lookup = vi.fn().mockResolvedValue(member("admin"));
    const result = await evaluateOrgAccess(session(), "northwind", "members:manage", lookup);
    expect(result).toEqual({
      status: "ok",
      user: { id: DB_USER, sub: "sub-priya", email: "priya@northwind.example", name: "Priya" },
      org: { id: NW.id, slug: "northwind", name: "Northwind Training" },
      role: "admin",
    });
    expect(lookup).toHaveBeenCalledWith(DB_USER, "northwind"); // by DB user id, never by email
  });

  it("not signed in -> unauthenticated (no database lookup)", async () => {
    const { evaluateOrgAccess } = await load();
    const lookup = vi.fn();
    expect(await evaluateOrgAccess(null, "northwind", "org:view", lookup)).toEqual({
      status: "unauthenticated",
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("expired access token -> unauthenticated", async () => {
    const { evaluateOrgAccess } = await load();
    const expired = session({ accessTokenExpiresAt: now() - 1 });
    expect(await evaluateOrgAccess(expired, "northwind", "org:view", vi.fn())).toEqual({
      status: "unauthenticated",
    });
  });

  it("old session without dbUserId -> stale-session (no database lookup)", async () => {
    const { evaluateOrgAccess } = await load();
    const lookup = vi.fn();
    const old = makeSession(); // created before user sync existed: no dbUserId
    expect(old.user.dbUserId).toBeUndefined();
    expect(await evaluateOrgAccess(old, "northwind", "org:view", lookup)).toEqual({
      status: "stale-session",
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("not a member (or unknown organization) -> not-found, same answer for both", async () => {
    const { evaluateOrgAccess } = await load();
    const lookup = vi.fn().mockResolvedValue(null);
    expect(await evaluateOrgAccess(session(), "acme", "org:view", lookup)).toEqual({
      status: "not-found",
    });
    expect(await evaluateOrgAccess(session(), "does-not-exist", "org:view", lookup)).toEqual({
      status: "not-found",
    });
  });

  it.each(["../etc", "a", "Bad Slug", "x".repeat(60), "-edge", "a--b", ""])(
    "invalid slug %j -> not-found without touching the database",
    async (slug) => {
      const { evaluateOrgAccess } = await load();
      const lookup = vi.fn();
      expect(await evaluateOrgAccess(session(), slug, "org:view", lookup)).toEqual({
        status: "not-found",
      });
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it("normalises the slug to lowercase before looking it up", async () => {
    const { evaluateOrgAccess } = await load();
    const lookup = vi.fn().mockResolvedValue(member("owner"));
    await evaluateOrgAccess(session(), "NorthWind", "org:view", lookup);
    expect(lookup).toHaveBeenCalledWith(DB_USER, "northwind");
  });

  it("suspended organization -> suspended, even for the owner", async () => {
    const { evaluateOrgAccess } = await load();
    const lookup = vi.fn().mockResolvedValue(member("owner", "suspended"));
    expect(await evaluateOrgAccess(session(), "northwind", "org:view", lookup)).toEqual({
      status: "suspended",
    });
  });

  it("role lacks the permission -> forbidden", async () => {
    const { evaluateOrgAccess } = await load();
    const lookup = vi.fn().mockResolvedValue(member("learner"));
    expect(await evaluateOrgAccess(session(), "northwind", "members:view", lookup)).toEqual({
      status: "forbidden",
    });
  });

  it("an unexpected role value from the database is treated as no access", async () => {
    const { evaluateOrgAccess } = await load();
    const lookup = vi.fn().mockResolvedValue(member("superadmin"));
    expect(await evaluateOrgAccess(session(), "northwind", "org:view", lookup)).toEqual({
      status: "not-found",
    });
  });
});

describe("requireOrgPermission (pages)", () => {
  /** Real requireOrgPermission, with the database lookup answered by a mock. */
  async function loadWithMembership(result: MembershipLookup | null) {
    const mod = await load();
    const ctx = await import("@/server/db/context");
    vi.mocked(ctx.withDbContext).mockResolvedValue(
      result ? [{ ...result.org, role: result.role }] : [],
    );
    return mod;
  }

  it("returns { user, org, role } when authorized", async () => {
    getSession.mockResolvedValue(session());
    const { requireOrgPermission } = await loadWithMembership(member("coordinator"));
    await expect(requireOrgPermission("northwind", "members:view")).resolves.toEqual({
      user: { id: DB_USER, sub: "sub-priya", email: "priya@northwind.example", name: "Priya" },
      org: { id: NW.id, slug: "northwind", name: "Northwind Training" },
      role: "coordinator",
    });
  });

  it("not signed in -> sign-in, returning to the organization page", async () => {
    getSession.mockResolvedValue(null);
    const { requireOrgPermission } = await loadWithMembership(null);
    await expect(requireOrgPermission("northwind", "org:view")).rejects.toThrow(
      "REDIRECT:/auth/login?returnTo=%2Forg%2Fnorthwind",
    );
  });

  it("old session without dbUserId -> sign-in again (custom returnTo kept)", async () => {
    getSession.mockResolvedValue(makeSession());
    const { requireOrgPermission } = await loadWithMembership(member("owner"));
    await expect(
      requireOrgPermission("northwind", "org:view", "/org/northwind/members"),
    ).rejects.toThrow("REDIRECT:/auth/login?returnTo=%2Forg%2Fnorthwind%2Fmembers");
  });

  it("not a member -> 404 (does not reveal the organization)", async () => {
    getSession.mockResolvedValue(session());
    const { requireOrgPermission } = await loadWithMembership(null);
    await expect(requireOrgPermission("acme", "org:view")).rejects.toThrow("NOT_FOUND");
  });

  it("suspended -> suspended page", async () => {
    getSession.mockResolvedValue(session());
    const { requireOrgPermission } = await loadWithMembership(member("owner", "suspended"));
    await expect(requireOrgPermission("northwind", "org:view")).rejects.toThrow(
      "REDIRECT:/access/suspended",
    );
  });

  it("insufficient role -> access denied page", async () => {
    getSession.mockResolvedValue(session());
    const { requireOrgPermission } = await loadWithMembership(member("assessor"));
    await expect(requireOrgPermission("northwind", "members:manage")).rejects.toThrow(
      "REDIRECT:/access/forbidden",
    );
  });
});

describe("checkOrgPermission (Server Actions)", () => {
  it("returns a result instead of redirecting", async () => {
    getSession.mockResolvedValue(session());
    const mod = await load();
    const ctx = await import("@/server/db/context");
    vi.mocked(ctx.withDbContext).mockResolvedValue([{ ...member("learner").org, role: "learner" }]);
    await expect(mod.checkOrgPermission("northwind", "members:manage")).resolves.toEqual({
      status: "forbidden",
    });
  });
});
