import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveSettingsAction } from "@/app/org/[slug]/settings/actions";
import { checkOrgPermission } from "@/server/authz/org-access";
import { orgSettingsSchema, updateOrgSettings } from "@/server/orgs/settings";

/** The settings Server Action (Stage 7.1): permission re-check, validation, messages. */
vi.mock("@/server/authz/org-access", () => ({ checkOrgPermission: vi.fn() }));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));
vi.mock("@/server/orgs/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/orgs/settings")>()),
  updateOrgSettings: vi.fn(),
}));

const ACCESS = {
  status: "ok" as const,
  user: { id: "00000000-0000-4000-8000-0000000000a2", sub: "s", email: "a@x.example", name: "A" },
  org: { id: "00000000-0000-4000-8000-000000001001", slug: "northwind", name: "Northwind" },
  role: "admin" as const,
};
const idle = { status: "idle" as const };
const fd = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const valid = {
  name: "Northwind Training",
  contactEmail: "office@northwind.example",
  contactPhone: "+61 2 9000 0000",
};

beforeEach(() => {
  vi.mocked(checkOrgPermission).mockReset();
  vi.mocked(updateOrgSettings).mockReset();
});

describe("saveSettingsAction", () => {
  it("checks org:update on the server and saves valid input", async () => {
    vi.mocked(checkOrgPermission).mockResolvedValue(ACCESS);
    vi.mocked(updateOrgSettings).mockResolvedValue({
      settings: {
        name: valid.name,
        slug: "northwind",
        contactEmail: valid.contactEmail,
        contactPhone: valid.contactPhone,
      },
      changed: ["name"],
    });
    const result = await saveSettingsAction("northwind", idle, fd(valid));
    expect(checkOrgPermission).toHaveBeenCalledWith("northwind", "org:update");
    expect(updateOrgSettings).toHaveBeenCalledWith(ACCESS, valid);
    expect(result).toEqual({ status: "success", message: "Settings saved." });
  });

  it("empty optional fields are saved as null; nothing changed -> 'No changes.'", async () => {
    vi.mocked(checkOrgPermission).mockResolvedValue(ACCESS);
    vi.mocked(updateOrgSettings).mockResolvedValue({
      settings: { name: "N", slug: "northwind", contactEmail: null, contactPhone: null },
      changed: [],
    });
    const result = await saveSettingsAction(
      "northwind",
      idle,
      fd({ name: "Northwind", contactEmail: " ", contactPhone: "" }),
    );
    expect(updateOrgSettings).toHaveBeenCalledWith(ACCESS, {
      name: "Northwind",
      contactEmail: null,
      contactPhone: null,
    });
    expect(result.message).toBe("No changes.");
  });

  it.each([
    ["forbidden", "Only owners and admins can change settings."],
    ["not-found", "Organization not found."],
    ["suspended", "This organization is suspended."],
  ] as const)("%s -> friendly error, nothing saved", async (status, message) => {
    vi.mocked(checkOrgPermission).mockResolvedValue({ status });
    expect(await saveSettingsAction("northwind", idle, fd(valid))).toEqual({
      status: "error",
      message,
    });
    expect(updateOrgSettings).not.toHaveBeenCalled();
  });

  it("not signed in -> sign-in redirect", async () => {
    vi.mocked(checkOrgPermission).mockResolvedValue({ status: "unauthenticated" });
    await expect(saveSettingsAction("northwind", idle, fd(valid))).rejects.toThrow(
      "REDIRECT:/auth/login?returnTo=%2Forg%2Fnorthwind%2Fsettings",
    );
  });

  it.each([
    ["blank name", { ...valid, name: "  " }, "name"],
    ["bad email", { ...valid, contactEmail: "not-an-email" }, "contactEmail"],
    ["short phone", { ...valid, contactPhone: "12-34" }, "contactPhone"],
    ["letters in phone", { ...valid, contactPhone: "call me" }, "contactPhone"],
  ])("%s -> field error, nothing saved", async (_label, fields, field) => {
    vi.mocked(checkOrgPermission).mockResolvedValue(ACCESS);
    const result = await saveSettingsAction("northwind", idle, fd(fields));
    expect(result.status).toBe("error");
    expect(Object.keys(result.fieldErrors ?? {})).toContain(field);
    expect(updateOrgSettings).not.toHaveBeenCalled();
  });

  it("a slug sent with the form is ignored (the schema has no slug)", () => {
    expect(orgSettingsSchema.safeParse({ ...valid, slug: "moved" }).success).toBe(false);
  });
});
