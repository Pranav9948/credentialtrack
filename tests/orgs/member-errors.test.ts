import { beforeEach, describe, expect, it, vi } from "vitest";
import { withDbContext } from "@/server/db/context";
import { MemberActionError, changeMemberRole, removeMember } from "@/server/orgs/members";

vi.mock("@/server/db/context", () => ({ withDbContext: vi.fn() }));

/** Drizzle wraps PostgreSQL errors; the code is on `cause`. */
const dbError = (code: string) => Object.assign(new Error("Failed query"), { cause: { code } });

const ACCESS = {
  user: { id: "00000000-0000-4000-8000-0000000000a1", sub: "s", email: "o@x.example", name: "O" },
  org: { id: "00000000-0000-4000-8000-000000001001", slug: "northwind", name: "Northwind" },
  role: "owner" as const,
};
const MEMBERSHIP = "00000000-0000-4000-8000-00000000ab01";

beforeEach(() => {
  vi.mocked(withDbContext).mockReset();
});

describe("member actions translate database refusals into safe messages", () => {
  it.each([
    ["changeMemberRole", () => changeMemberRole(ACCESS, MEMBERSHIP, "admin")],
    ["removeMember", () => removeMember(ACCESS, MEMBERSHIP)],
  ])("%s: last-owner violation (23514) -> friendly message", async (_name, run) => {
    vi.mocked(withDbContext).mockRejectedValue(dbError("23514"));
    await expect(run()).rejects.toThrow(
      new MemberActionError("An organization must keep at least one active owner."),
    );
  });

  it.each([
    ["changeMemberRole", () => changeMemberRole(ACCESS, MEMBERSHIP, "coordinator")],
    ["removeMember", () => removeMember(ACCESS, MEMBERSHIP)],
  ])("%s: integration acting-member guard (23514) -> its own message", async (_name, run) => {
    vi.mocked(withDbContext).mockRejectedValue(
      Object.assign(new Error("Failed query"), {
        cause: {
          code: "23514",
          message: "This member acts for an integration: reassign the integration first",
        },
      }),
    );
    await expect(run()).rejects.toThrow(
      new MemberActionError(
        "This member acts for an integration. Reassign the integration to another owner or admin first.",
      ),
    );
  });

  it("permission refusal (42501) -> friendly message", async () => {
    vi.mocked(withDbContext).mockRejectedValue(dbError("42501"));
    await expect(changeMemberRole(ACCESS, MEMBERSHIP, "admin")).rejects.toThrow(
      "You do not have permission to make that change.",
    );
  });

  it("unexpected database errors are not disguised as rule messages", async () => {
    vi.mocked(withDbContext).mockRejectedValue(dbError("08006"));
    const error = await removeMember(ACCESS, MEMBERSHIP).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(MemberActionError);
  });
});
