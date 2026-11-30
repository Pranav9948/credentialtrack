import { describe, expect, it } from "vitest";
import {
  PROTECTED_ATTRIBUTES,
  planProtectedAttributeRemoval,
  refusalMessage,
  type RoleAttributes,
} from "../../scripts/db/role-plan.mts";

/**
 * Bootstrap decisions for SUPERUSER / REPLICATION / BYPASSRLS (scripts/db/role-plan.mts).
 * The real database behaviour (RDS-like non-superuser admin, legacy role upgrade, reruns) is
 * exercised with the bootstrap script itself; see docs/DEPLOYMENT.md.
 */
const role = (rolname: string, attrs: Partial<RoleAttributes> = {}): RoleAttributes => ({
  rolname,
  rolsuper: false,
  rolreplication: false,
  rolbypassrls: false,
  ...attrs,
});
const RLS = "credentialtrack_rls";
const clean = [role("credentialtrack_app"), role("credentialtrack_owner"), role(RLS)];

describe("planProtectedAttributeRemoval", () => {
  it("clean roles: nothing to change (so no locked attribute is ever mentioned)", () => {
    for (const helperPoliciesReady of [true, false]) {
      expect(
        planProtectedAttributeRemoval(clean, { helperRole: RLS, helperPoliciesReady }),
      ).toEqual({ remove: [], postponed: [] });
    }
  });

  it("legacy helper role WITH BYPASSRLS, helper policies in place: remove it (AWS upgrade)", () => {
    const roles = [role("credentialtrack_app"), role(RLS, { rolbypassrls: true })];
    expect(
      planProtectedAttributeRemoval(roles, { helperRole: RLS, helperPoliciesReady: true }),
    ).toEqual({ remove: [{ role: RLS, attribute: "BYPASSRLS" }], postponed: [] });
  });

  it("legacy helper role WITH BYPASSRLS on a database still before 0014: postpone, never break", () => {
    const plan = planProtectedAttributeRemoval([role(RLS, { rolbypassrls: true })], {
      helperRole: RLS,
      helperPoliciesReady: false,
    });
    expect(plan.remove).toEqual([]);
    expect(plan.postponed).toEqual([
      expect.objectContaining({ role: RLS, attribute: "BYPASSRLS" }),
    ]);
    expect(plan.postponed[0].reason).toMatch(/migration 0014/);
  });

  it("only the helper's BYPASSRLS can be postponed; the app's is removed at once", () => {
    const roles = [
      role("credentialtrack_app", { rolbypassrls: true }),
      role(RLS, { rolbypassrls: true }),
    ];
    const plan = planProtectedAttributeRemoval(roles, {
      helperRole: RLS,
      helperPoliciesReady: false,
    });
    expect(plan.remove).toEqual([{ role: "credentialtrack_app", attribute: "BYPASSRLS" }]);
    expect(plan.postponed.map((p) => p.role)).toEqual([RLS]);
  });

  it("removes exactly the attributes that are set, one change each, in a fixed order", () => {
    const roles = [
      role("credentialtrack_owner", { rolsuper: true, rolreplication: true, rolbypassrls: true }),
    ];
    expect(
      planProtectedAttributeRemoval(roles, { helperRole: RLS, helperPoliciesReady: true }).remove,
    ).toEqual(
      PROTECTED_ATTRIBUTES.map((attribute) => ({ role: "credentialtrack_owner", attribute })),
    );
  });

  it("rerun after a successful upgrade is a no-op", () => {
    const afterUpgrade = [role(RLS)];
    expect(
      planProtectedAttributeRemoval(afterUpgrade, { helperRole: RLS, helperPoliciesReady: true }),
    ).toEqual({ remove: [], postponed: [] });
  });
});

describe("refusalMessage", () => {
  it("explains the PostgreSQL rule, names the admin, and warns not to drop the role", () => {
    const message = refusalMessage({ role: RLS, attribute: "BYPASSRLS" }, "ctadmin");
    expect(message).toContain("BYPASSRLS");
    expect(message).toContain('"ctadmin"');
    expect(message).toMatch(/do not drop the role/);
  });
});
