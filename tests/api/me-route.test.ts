import { beforeEach, describe, expect, it, vi } from "vitest";
import * as route from "@/app/api/v1/me/route";
import { evaluateOrgAccess } from "@/server/authz/org-access";
import { getMe } from "@/server/users/me";
import { TEST_USER, makeRequest, makeSession, sessionCookie } from "../helpers";

vi.mock("@/server/users/me", () => ({ getMe: vi.fn() }));
vi.mock("@/server/authz/org-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/authz/org-access")>()),
  evaluateOrgAccess: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(getMe).mockReset();
  vi.mocked(evaluateOrgAccess).mockReset();
});

const DB_USER_ID = "7c4be3d0-1a6d-4711-a727-3ea786e26c28";
const ctx = { params: Promise.resolve({}) };
const cookies = () => sessionCookie(makeSession({ user: { ...TEST_USER, dbUserId: DB_USER_ID } }));
const ME = { user: { id: DB_USER_ID }, organizations: [], activeOrganization: null };

describe("GET /api/v1/me (wiring)", () => {
  it("only GET is exported (Next.js answers other methods with 405)", () => {
    expect(Object.keys(route).sort()).toEqual(["GET"]);
  });

  it("without ?org: calls getMe(userId, null) and wraps the result in { data }", async () => {
    vi.mocked(getMe).mockResolvedValue(ME as never);
    const res = await route.GET(makeRequest("/api/v1/me", { cookies: await cookies() }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: ME });
    expect(getMe).toHaveBeenCalledWith(DB_USER_ID, null);
    expect(evaluateOrgAccess).not.toHaveBeenCalled();
  });

  it("with ?org: checks org:view with the Stage 5 rules, then passes the checked org", async () => {
    const org = { id: "a1f0c3d2-0000-4000-8000-000000000001", slug: "northwind", name: "N" };
    vi.mocked(evaluateOrgAccess).mockResolvedValue({
      status: "ok",
      user: { id: DB_USER_ID, sub: "s", email: "e", name: "n" },
      org,
      role: "learner",
    });
    vi.mocked(getMe).mockResolvedValue(ME as never);
    await route.GET(makeRequest("/api/v1/me?org=northwind", { cookies: await cookies() }), ctx);
    expect(vi.mocked(evaluateOrgAccess).mock.calls[0].slice(1)).toEqual(["northwind", "org:view"]);
    expect(getMe).toHaveBeenCalledWith(DB_USER_ID, { ...org, role: "learner" });
  });

  it.each([
    ["?org=", "empty"],
    [`?org=${"a".repeat(101)}`, "too long"],
    ["?org=a&org=b", "repeated"],
    ["?unknown=1", "unknown parameter"],
  ])("%s (%s) -> 400 and getMe is not called", async (search) => {
    const res = await route.GET(
      makeRequest(`/api/v1/me${search}`, { cookies: await cookies() }),
      ctx,
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("VALIDATION_FAILED");
    expect(getMe).not.toHaveBeenCalled();
  });

  it("not signed in -> 401 JSON, getMe is not called", async () => {
    const res = await route.GET(makeRequest("/api/v1/me"), ctx);
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(getMe).not.toHaveBeenCalled();
  });
});
