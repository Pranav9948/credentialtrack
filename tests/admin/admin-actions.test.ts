import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderOrgAction, setOrgStatusAction } from "@/app/admin/actions";
import {
  AdminActionError,
  createOrganizationForProvider,
  setOrganizationStatus,
} from "@/server/admin/organizations";
import { checkPlatformAdmin } from "@/server/authz/platform-admin";
import { SlugTakenError } from "@/server/orgs/organizations";

vi.mock("next/cache", () => ({ refresh: vi.fn() }));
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
const ORG_ID = "00000000-0000-4000-8000-000000001001";
const idle = { status: "idle" as const };
const fd = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

vi.mock("@/server/authz/platform-admin", () => ({ checkPlatformAdmin: vi.fn() }));
vi.mock("@/server/admin/organizations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/admin/organizations")>()),
  createOrganizationForProvider: vi.fn(),
  setOrganizationStatus: vi.fn(),
}));

describe("admin actions re-check the flag", () => {
  const create = () =>
    createProviderOrgAction(
      idle,
      fd({ name: "Provider Co", slug: "provider-co", ownerEmail: "Owner@Provider.Example" }),
    );

  beforeEach(() => {
    vi.mocked(checkPlatformAdmin).mockReset().mockResolvedValue({ status: "ok", user: ADMIN });
    vi.mocked(createOrganizationForProvider)
      .mockReset()
      .mockResolvedValue({ id: ORG_ID, slug: "provider-co" });
    vi.mocked(setOrganizationStatus).mockReset().mockResolvedValue();
  });

  it("non-admins learn nothing and nothing happens", async () => {
    vi.mocked(checkPlatformAdmin).mockResolvedValue({ status: "not-admin" });
    expect(await create()).toEqual({ status: "error", message: "Not found." });
    expect(await setOrgStatusAction(ORG_ID, "suspended")).toEqual({
      status: "error",
      message: "Not found.",
    });
    expect(createOrganizationForProvider).not.toHaveBeenCalled();
    expect(setOrganizationStatus).not.toHaveBeenCalled();
  });

  it.each(["unauthenticated", "stale-session"] as const)("%s -> sign-in", async (status) => {
    vi.mocked(checkPlatformAdmin).mockResolvedValue({ status });
    await expect(setOrgStatusAction(ORG_ID, "suspended")).rejects.toThrow(
      "REDIRECT:/auth/login?returnTo=%2Fadmin",
    );
  });

  it("creates for a provider with validated, normalised input", async () => {
    expect((await create()).status).toBe("success");
    expect(createOrganizationForProvider).toHaveBeenCalledWith(
      { user: ADMIN },
      {
        name: "Provider Co",
        slug: "provider-co",
        ownerEmail: "owner@provider.example",
      },
    );
  });

  it("rejects invalid input before touching the database", async () => {
    const result = await createProviderOrgAction(
      idle,
      fd({ name: "X", slug: "Bad Slug", ownerEmail: "o@p.example" }),
    );
    expect(result.status).toBe("error");
    expect(createOrganizationForProvider).not.toHaveBeenCalled();
  });

  it("explains a taken slug and other rule violations; hides unexpected details", async () => {
    vi.mocked(createOrganizationForProvider).mockRejectedValue(new SlugTakenError());
    expect((await create()).message).toMatch(/already taken/);
    vi.mocked(setOrganizationStatus).mockRejectedValue(new AdminActionError("Already suspended."));
    expect(await setOrgStatusAction(ORG_ID, "suspended")).toEqual({
      status: "error",
      message: "Already suspended.",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(setOrganizationStatus).mockRejectedValue(new Error("db at 10.0.0.9 down"));
    expect(await setOrgStatusAction(ORG_ID, "active")).toEqual({
      status: "error",
      message: "Something went wrong. Please try again.",
    });
  });

  it("only accepts the two known statuses", async () => {
    expect((await setOrgStatusAction(ORG_ID, "deleted" as "active")).status).toBe("error");
    expect(setOrganizationStatus).not.toHaveBeenCalled();
  });
});
