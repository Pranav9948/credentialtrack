import { beforeEach, describe, expect, it, vi } from "vitest";
import { createOrganizationAction } from "@/app/orgs/new/actions";
import { requireUserSession } from "@/server/auth/current-user";
import { SlugTakenError, createOrganization } from "@/server/orgs/organizations";
import { makeSession } from "../helpers";

vi.mock("@/server/auth/current-user", () => ({ requireUserSession: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));
vi.mock("@/server/orgs/organizations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/orgs/organizations")>()),
  createOrganization: vi.fn(),
}));

const DB_USER = "00000000-0000-4000-8000-0000000000d1";
const idle = { status: "idle" as const };

function form(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

beforeEach(() => {
  const session = makeSession();
  vi.mocked(requireUserSession)
    .mockReset()
    .mockResolvedValue({ ...session, user: { ...session.user, dbUserId: DB_USER } });
  vi.mocked(createOrganization)
    .mockReset()
    .mockResolvedValue({ id: "new-id", slug: "nina-training" });
});

describe("createOrganizationAction", () => {
  it("creates the organization as the signed-in user and redirects to its dashboard", async () => {
    await expect(
      createOrganizationAction(idle, form({ name: " Nina Training ", slug: "Nina-Training" })),
    ).rejects.toThrow("REDIRECT:/org/nina-training/dashboard");
    expect(createOrganization).toHaveBeenCalledWith(DB_USER, {
      name: "Nina Training",
      slug: "nina-training",
    });
  });

  it("checks the session inside the action (signed-out or old sessions go to sign-in)", async () => {
    vi.mocked(requireUserSession).mockRejectedValue(
      new Error("REDIRECT:/auth/login?returnTo=%2Forgs%2Fnew"),
    );
    await expect(createOrganizationAction(idle, form({ name: "X", slug: "xyz" }))).rejects.toThrow(
      "REDIRECT:/auth/login",
    );
    expect(requireUserSession).toHaveBeenCalledWith("/orgs/new");
    expect(createOrganization).not.toHaveBeenCalled();
  });

  it("ignores any owner or user id sent from the browser", async () => {
    await createOrganizationAction(
      idle,
      form({
        name: "Evil",
        slug: "evil-org",
        ownerUserId: "someone-else",
        createdByUserId: "x",
        role: "admin",
      }),
    ).catch(() => {});
    expect(createOrganization).toHaveBeenCalledWith(DB_USER, { name: "Evil", slug: "evil-org" });
  });

  it("returns field errors for invalid input without touching the database", async () => {
    const result = await createOrganizationAction(idle, form({ name: "", slug: "a--b" }));
    expect(result).toEqual({
      status: "error",
      fieldErrors: {
        name: "Please enter a name.",
        slug: expect.stringMatching(/3-40 lowercase letters/),
      },
      values: { name: "", slug: "a--b" },
    });
    expect(createOrganization).not.toHaveBeenCalled();
  });

  it("explains a taken slug (including a different letter case)", async () => {
    vi.mocked(createOrganization).mockRejectedValue(new SlugTakenError());
    const result = await createOrganizationAction(idle, form({ name: "North", slug: "NORTHWIND" }));
    expect(result.fieldErrors?.slug).toBe("That URL is already taken. Please choose another.");
  });

  it("shows a generic message for unexpected errors (details only in server logs)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(createOrganization).mockRejectedValue(new Error("connection refused at 10.0.0.5"));
    const result = await createOrganizationAction(idle, form({ name: "North", slug: "north-two" }));
    expect(result).toMatchObject({
      status: "error",
      message: "Could not create the organization. Please try again.",
    });
    expect(JSON.stringify(result)).not.toContain("10.0.0.5");
  });
});
