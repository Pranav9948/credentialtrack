import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  changeRoleAction,
  inviteMemberAction,
  removeMemberAction,
  revokeInvitationAction,
} from "@/app/org/[slug]/members/actions";
import { acceptInvitationAction } from "@/app/orgs/invitation-actions";
import { requireUserSession } from "@/server/auth/current-user";
import { checkOrgPermission } from "@/server/authz/org-access";
import {
  MemberActionError,
  acceptInvitation,
  changeMemberRole,
  inviteMember,
  removeMember,
  revokeInvitation,
} from "@/server/orgs/members";
import { makeSession } from "../helpers";

vi.mock("@/server/authz/org-access", () => ({ checkOrgPermission: vi.fn() }));
vi.mock("@/server/auth/current-user", () => ({ requireUserSession: vi.fn() }));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));
vi.mock("@/server/orgs/members", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/orgs/members")>()),
  inviteMember: vi.fn(),
  revokeInvitation: vi.fn(),
  changeMemberRole: vi.fn(),
  removeMember: vi.fn(),
  acceptInvitation: vi.fn(),
}));

const ACCESS = {
  user: { id: "00000000-0000-4000-8000-0000000000a2", sub: "s", email: "a@x.example", name: "A" },
  org: { id: "00000000-0000-4000-8000-000000001001", slug: "northwind", name: "Northwind" },
  role: "admin" as const,
};
const MEMBERSHIP = "00000000-0000-4000-8000-00000000ab01";
const idle = { status: "idle" as const };
const fd = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

beforeEach(() => {
  vi.mocked(checkOrgPermission)
    .mockReset()
    .mockResolvedValue({ status: "ok", ...ACCESS });
  for (const fn of [
    inviteMember,
    revokeInvitation,
    changeMemberRole,
    removeMember,
    acceptInvitation,
  ]) {
    vi.mocked(fn).mockReset();
  }
});

describe("member management actions re-check permission on the server", () => {
  const actions = {
    invite: () =>
      inviteMemberAction("northwind", idle, fd({ email: "n@x.example", role: "learner" })),
    revoke: () => revokeInvitationAction("northwind", MEMBERSHIP),
    changeRole: () => changeRoleAction("northwind", MEMBERSHIP, idle, fd({ role: "assessor" })),
    remove: () => removeMemberAction("northwind", MEMBERSHIP),
  };

  it.each(Object.keys(actions))(
    "%s asks for members:manage on the slug from the URL",
    async (name) => {
      await actions[name as keyof typeof actions]();
      expect(checkOrgPermission).toHaveBeenCalledWith("northwind", "members:manage");
    },
  );

  it.each([
    ["forbidden", "You do not have permission to manage members."],
    ["suspended", "This organization is suspended."],
    ["not-found", "Organization not found."],
  ] as const)(
    "refuses when access is %s, without touching the database",
    async (status, message) => {
      vi.mocked(checkOrgPermission).mockResolvedValue({ status });
      for (const run of Object.values(actions)) {
        expect(await run()).toEqual({ status: "error", message });
      }
      expect(inviteMember).not.toHaveBeenCalled();
      expect(changeMemberRole).not.toHaveBeenCalled();
      expect(removeMember).not.toHaveBeenCalled();
      expect(revokeInvitation).not.toHaveBeenCalled();
    },
  );

  it.each(["unauthenticated", "stale-session"] as const)(
    "%s -> sign-in, back to the members page",
    async (status) => {
      vi.mocked(checkOrgPermission).mockResolvedValue({ status });
      await expect(actions.remove()).rejects.toThrow(
        "REDIRECT:/auth/login?returnTo=%2Forg%2Fnorthwind%2Fmembers",
      );
    },
  );

  it("passes the authorized access (never browser data) to the operation", async () => {
    await actions.changeRole();
    expect(changeMemberRole).toHaveBeenCalledWith(ACCESS, MEMBERSHIP, "assessor");
  });

  it("shows rule violations as friendly messages", async () => {
    vi.mocked(removeMember).mockRejectedValue(
      new MemberActionError("Only an owner can remove an owner."),
    );
    expect(await actions.remove()).toEqual({
      status: "error",
      message: "Only an owner can remove an owner.",
    });
  });

  it("hides unexpected error details", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(removeMember).mockRejectedValue(new Error("connection to 10.1.2.3 refused"));
    const result = await actions.remove();
    expect(result).toEqual({ status: "error", message: "Something went wrong. Please try again." });
  });

  it("validates the invite form and the role before doing anything", async () => {
    expect(
      (await inviteMemberAction("northwind", idle, fd({ email: "nope", role: "learner" }))).status,
    ).toBe("error");
    expect(
      (await changeRoleAction("northwind", MEMBERSHIP, idle, fd({ role: "superadmin" }))).status,
    ).toBe("error");
    expect(inviteMember).not.toHaveBeenCalled();
    expect(changeMemberRole).not.toHaveBeenCalled();
  });
});

describe("acceptInvitationAction", () => {
  beforeEach(() => {
    const session = makeSession();
    vi.mocked(requireUserSession)
      .mockReset()
      .mockResolvedValue({ ...session, user: { ...session.user, dbUserId: ACCESS.user.id } });
  });

  it("accepts as the signed-in user and goes to the organization", async () => {
    vi.mocked(acceptInvitation).mockResolvedValue({ orgSlug: "northwind" });
    await expect(acceptInvitationAction("inv-1")).rejects.toThrow(
      "REDIRECT:/org/northwind/dashboard",
    );
    expect(acceptInvitation).toHaveBeenCalledWith(ACCESS.user.id, "inv-1");
  });

  it("requires a complete signed-in session", async () => {
    vi.mocked(requireUserSession).mockRejectedValue(
      new Error("REDIRECT:/auth/login?returnTo=%2Forgs"),
    );
    await expect(acceptInvitationAction("inv-1")).rejects.toThrow("REDIRECT:/auth/login");
    expect(acceptInvitation).not.toHaveBeenCalled();
  });

  it("explains an invitation that is not available", async () => {
    vi.mocked(acceptInvitation).mockRejectedValue(
      new MemberActionError("This invitation is no longer available."),
    );
    expect(await acceptInvitationAction("inv-1")).toEqual({
      status: "error",
      message: "This invitation is no longer available.",
    });
  });
});
