import { describe, expect, it } from "vitest";
import {
  MEMBER_ROLES,
  PERMISSIONS,
  hasPermission,
  isMemberRole,
  permissionsOf,
  type MemberRole,
  type Permission,
} from "@/server/authz/permissions";

/**
 * The approved Stage 5 matrix, written out independently of the implementation.
 * If someone changes permissions.ts by accident, this table catches it.
 *            owner  admin  coord  assess learner
 */
const EXPECTED: Record<Permission, [boolean, boolean, boolean, boolean, boolean]> = {
  "org:view": [true, true, true, true, true],
  "org:update": [true, true, false, false, false],
  "org:delete": [true, false, false, false, false],
  "members:view": [true, true, true, true, false],
  "members:manage": [true, true, false, false, false],
  "members:manage-owners": [true, false, false, false, false],
  // Stage 6.5: staff view programs/cohorts; learners not until the Enrollments step.
  "programs:view": [true, true, true, true, false],
  "cohorts:view": [true, true, true, true, false],
  // Stage 6.6: staff view enrollments; learners see only their own (records:view-own).
  "enrollments:view": [true, true, true, true, false],
  "programs:manage": [true, true, true, false, false],
  "cohorts:manage": [true, true, true, false, false],
  "learners:enroll": [true, true, true, false, false],
  "assessments:conduct": [true, true, true, true, false],
  "certificates:issue": [true, true, true, false, false],
  "reports:view": [true, true, true, false, false],
  "records:view-own": [false, false, false, false, true],
  // Stage 13 integrations (design D3): owners and admins only.
  "integrations:manage": [true, true, false, false, false],
  // Stage 14 (decision A2): owners, admins and coordinators review; only owners and admins switch.
  "assistant:review": [true, true, true, false, false],
  "assistant:switch": [true, true, false, false, false],
};

const ROLE_ORDER: MemberRole[] = ["owner", "admin", "coordinator", "assessor", "learner"];

describe("permission matrix", () => {
  it("covers exactly the five approved roles and every permission", () => {
    expect([...MEMBER_ROLES]).toEqual(ROLE_ORDER);
    expect([...PERMISSIONS].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  const cases = PERMISSIONS.flatMap((permission) =>
    ROLE_ORDER.map((role, i) => [role, permission, EXPECTED[permission][i]] as const),
  );

  it.each(cases)("%s / %s -> %s", (role, permission, expected) => {
    expect(hasPermission(role, permission)).toBe(expected);
  });

  it("has no training-hours permissions left (hours were removed, drizzle/0043)", () => {
    for (const p of ["hours:submit-own", "hours:approve", "audit:view"]) {
      expect(PERMISSIONS as readonly string[]).not.toContain(p);
      for (const role of ROLE_ORDER) expect(hasPermission(role, p)).toBe(false);
    }
  });

  it("denies unknown roles and unknown permissions", () => {
    expect(hasPermission("superadmin", "org:view")).toBe(false);
    expect(hasPermission("platform_admin", "members:manage")).toBe(false);
    expect(hasPermission("owner", "everything")).toBe(false);
    expect(hasPermission("", "")).toBe(false);
    expect(hasPermission("__proto__", "org:view")).toBe(false);
    expect(hasPermission("owner", "constructor")).toBe(false);
  });

  it("owner can do everything an admin can (and more)", () => {
    for (const p of permissionsOf("admin")) expect(hasPermission("owner", p)).toBe(true);
    expect(permissionsOf("owner").length).toBeGreaterThan(permissionsOf("admin").length);
  });

  it("only owners manage owners or delete the organization", () => {
    for (const role of ROLE_ORDER.filter((r) => r !== "owner")) {
      expect(hasPermission(role, "members:manage-owners")).toBe(false);
      expect(hasPermission(role, "org:delete")).toBe(false);
    }
  });

  it("learners can view the org and their own records only", () => {
    expect(permissionsOf("learner")).toEqual(["org:view", "records:view-own"]);
  });

  it("isMemberRole accepts only the five roles", () => {
    for (const role of ROLE_ORDER) expect(isMemberRole(role)).toBe(true);
    for (const bad of ["Owner", "platform_admin", "", null, 1])
      expect(isMemberRole(bad)).toBe(false);
  });
});
