import { beforeEach, describe, expect, it, vi } from "vitest";
import { updateNameAction } from "@/app/profile/actions";
import { updateUserName } from "@/server/auth/cognito-user";
import { requireSession, saveSession } from "@/server/auth/current-user";
import { updateUserNameInDb } from "@/server/users/sync";
import { TEST_USER, makeSession } from "../helpers";

vi.mock("@/server/auth/current-user", () => ({ requireSession: vi.fn(), saveSession: vi.fn() }));
vi.mock("@/server/auth/cognito-user", () => ({ updateUserName: vi.fn() }));
vi.mock("@/server/users/sync", () => ({ updateUserNameInDb: vi.fn() }));

const idle = { status: "idle" as const };
const form = (name: unknown) => {
  const fd = new FormData();
  if (typeof name === "string") fd.set("name", name);
  return fd;
};

beforeEach(() => {
  vi.mocked(requireSession).mockReset().mockResolvedValue(makeSession());
  vi.mocked(saveSession).mockReset();
  vi.mocked(updateUserName).mockReset().mockResolvedValue();
  vi.mocked(updateUserNameInDb).mockReset().mockResolvedValue();
});

describe("updateNameAction (profile)", () => {
  it("also updates the database copy of the name, matched by Cognito sub", async () => {
    await updateNameAction(idle, form("Test Learner Two"));
    expect(updateUserNameInDb).toHaveBeenCalledWith(TEST_USER.sub, "Test Learner Two");
    // Cognito first, then the database copy.
    expect(vi.mocked(updateUserName).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(updateUserNameInDb).mock.invocationCallOrder[0],
    );
  });

  it("still succeeds if the database copy fails (re-synced at next sign-in)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(updateUserNameInDb).mockRejectedValue(new Error("db down"));
    const result = await updateNameAction(idle, form("Test Learner Two"));
    expect(result.status).toBe("success");
    expect(saveSession).toHaveBeenCalled();
  });

  it("does not touch the database when Cognito rejects the change", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(updateUserName).mockRejectedValue(new Error("Cognito failed"));
    await updateNameAction(idle, form("Test Learner Two"));
    expect(updateUserNameInDb).not.toHaveBeenCalled();
  });

  it("updates the name in Cognito using the user's own access token, then the session", async () => {
    const result = await updateNameAction(idle, form("  Test Learner Two  "));
    expect(result).toEqual({ status: "success", message: "Your name has been updated." });
    expect(updateUserName).toHaveBeenCalledWith("synthetic-access-token", "Test Learner Two");
    expect(vi.mocked(saveSession).mock.calls[0][0].user.name).toBe("Test Learner Two");
  });

  it("checks the session inside the action (does not trust the page)", async () => {
    vi.mocked(requireSession).mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(updateNameAction(idle, form("X"))).rejects.toThrow("NEXT_REDIRECT");
    expect(requireSession).toHaveBeenCalledWith("/profile");
    expect(updateUserName).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined, "Please enter your name."],
    ["empty", "   ", "Please enter your name."],
    ["too long", "a".repeat(101), "Name must be 100 characters or fewer."],
    ["control characters", "Test\u0000Learner", "Name contains invalid characters."],
  ])("rejects a %s name", async (_label, value, message) => {
    const result = await updateNameAction(idle, form(value));
    expect(result).toEqual({ status: "error", message });
    expect(updateUserName).not.toHaveBeenCalled();
    expect(saveSession).not.toHaveBeenCalled();
  });

  it("does nothing when the name is unchanged", async () => {
    const result = await updateNameAction(idle, form("Test Learner"));
    expect(result.status).toBe("success");
    expect(updateUserName).not.toHaveBeenCalled();
  });

  it("reports a friendly error if Cognito fails, without changing the session", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(updateUserName).mockRejectedValue(new Error("UpdateUserAttributes failed (400)"));
    const result = await updateNameAction(idle, form("New Name"));
    expect(result).toEqual({
      status: "error",
      message: "Could not update your name. Please try again.",
    });
    expect(saveSession).not.toHaveBeenCalled();
  });
});
