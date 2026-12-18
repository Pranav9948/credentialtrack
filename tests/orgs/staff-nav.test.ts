import { describe, expect, it } from "vitest";
import { navItemsFor } from "@/components/org-nav";
import { STAFF_ROLES, isStaffRole } from "@/server/orgs/staff";

describe("staff roles (Stage 7.2)", () => {
  it("staff are owner, admin, coordinator and assessor - not learner", () => {
    expect([...STAFF_ROLES]).toEqual(["owner", "admin", "coordinator", "assessor"]);
    expect(isStaffRole("learner")).toBe(false);
    expect(isStaffRole("not-a-role")).toBe(false);
  });
});

describe("Staff link in the organization navigation", () => {
  const keys = (role: Parameters<typeof navItemsFor>[0]) => navItemsFor(role).map((i) => i.key);

  it.each(["owner", "admin", "coordinator", "assessor"] as const)("%s sees Staff", (role) => {
    expect(keys(role)).toContain("staff");
  });

  it("learners do not see Staff (or Members or Settings)", () => {
    // Stage 11.10 adds "My certificates"; Stage 12.3 "My report"; Stage 12.12 removes "My hours";
    // Stage 14.6 adds "Ask the assistant".
    expect(keys("learner")).toEqual([
      "overview",
      "assistant",
      "my-training",
      "my-progress",
      "my-certificates",
      "my-report",
    ]);
  });
});
