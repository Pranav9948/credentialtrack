/**
 * Which "protected" role attributes the bootstrap must remove, and when (pure logic, unit-tested
 * in tests/scripts/role-plan.test.ts).
 *
 * SUPERUSER, REPLICATION and BYPASSRLS are special in PostgreSQL 16+: a role may only change
 * one of them if it holds that power itself. On Amazon RDS the master user is not a superuser
 * and has no REPLICATION, but it CAN bypass RLS (it created credentialtrack_rls WITH BYPASSRLS
 * in an earlier deployment attempt - PostgreSQL checks the same rule for creating and for
 * changing). So the bootstrap never mentions an attribute that is already off, and only removes
 * the ones that are actually set; PostgreSQL itself decides whether that is allowed.
 *
 * Timing: credentialtrack_rls may only lose BYPASSRLS once every database has the helper
 * policies of drizzle/0014 (otherwise the RLS helper functions would suddenly see no rows on a
 * database that is still at an older migration). Until then the removal is postponed; the
 * deployment migrator runs the bootstrap again after the migrations.
 */

export const PROTECTED_ATTRIBUTES = ["SUPERUSER", "REPLICATION", "BYPASSRLS"] as const;
export type ProtectedAttribute = (typeof PROTECTED_ATTRIBUTES)[number];

const COLUMN: Record<ProtectedAttribute, "rolsuper" | "rolreplication" | "rolbypassrls"> = {
  SUPERUSER: "rolsuper",
  REPLICATION: "rolreplication",
  BYPASSRLS: "rolbypassrls",
};

export interface RoleAttributes {
  rolname: string;
  rolsuper: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
}

export interface AttributeChange {
  role: string;
  attribute: ProtectedAttribute;
}

export interface AttributePlan {
  /** Run `ALTER ROLE <role> WITH NO<attribute>` for each, in this order. */
  remove: AttributeChange[];
  /** Left in place for now (with the reason); the next bootstrap run removes them. */
  postponed: (AttributeChange & { reason: string })[];
}

export function planProtectedAttributeRemoval(
  roles: readonly RoleAttributes[],
  options: { helperRole: string; helperPoliciesReady: boolean },
): AttributePlan {
  const plan: AttributePlan = { remove: [], postponed: [] };
  for (const role of roles) {
    for (const attribute of PROTECTED_ATTRIBUTES) {
      if (!role[COLUMN[attribute]]) continue; // already off: never mention it
      const change = { role: role.rolname, attribute };
      if (
        role.rolname === options.helperRole &&
        attribute === "BYPASSRLS" &&
        !options.helperPoliciesReady
      ) {
        plan.postponed.push({
          ...change,
          reason:
            "some tables do not have the helper policy yet (migration 0014); " +
            "run the migrations, then this script again",
        });
      } else {
        plan.remove.push(change);
      }
    }
  }
  return plan;
}

/** RLS tables in `public` that still lack the helper policy (empty = ready). */
export const TABLES_MISSING_HELPER_POLICY_SQL = `
  SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
     AND NOT EXISTS (SELECT 1 FROM pg_policy p
                      WHERE p.polrelid = c.oid AND p.polname = 'rls_helper_all')
   ORDER BY c.relname`;

/** A clear explanation when PostgreSQL refuses to remove an attribute. */
export function refusalMessage(change: AttributeChange, adminRole: string): string {
  return (
    `Could not remove ${change.attribute} from ${change.role}: PostgreSQL only lets roles that ` +
    `hold ${change.attribute} themselves change it, and "${adminRole}" does not. ` +
    `The role was probably created by a different administrator. Nothing was changed; ` +
    `send this message for help (do not drop the role: it owns the RLS helper functions).`
  );
}
