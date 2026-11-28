import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Regression test (Stage 5 security review): two owners demoting/removing EACH OTHER at the
 * same time must not leave an organization with zero owners. Each change touches a
 * different row, so without serialization both "another owner still exists" checks pass.
 * Uses two separate connections as the restricted app role, with real concurrency.
 */
describe.skipIf(!hasTestDatabase)("last-owner protection under concurrency (app role)", () => {
  let su: pg.Client;
  const run = randomUUID().slice(0, 6);
  const A = { id: randomUUID(), sub: `t59-${run}-a`, email: `a.${run}@t59.example` };
  const B = { id: randomUUID(), sub: `t59-${run}-b`, email: `b.${run}@t59.example` };

  beforeAll(async () => {
    su = new pg.Client({ connectionString: TEST_DB.admin });
    await su.connect();
    for (const u of [A, B]) {
      await su.query("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,'T59')", [
        u.id,
        u.sub,
        u.email,
      ]);
    }
  });

  afterAll(async () => {
    await su.query("DELETE FROM organizations WHERE slug::text LIKE $1", [`t59-${run}-%`]);
    await su.query("DELETE FROM users WHERE cognito_sub LIKE $1", [`t59-${run}-%`]);
    await su.end();
  });

  /** A fresh organization with exactly two active owners, A and B. */
  async function orgWithTwoOwners(): Promise<string> {
    const id = randomUUID();
    await su.query(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T59 Org',$3)",
      [id, `t59-${run}-${id.slice(0, 8)}`, A.id],
    );
    await su.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner'), ($1,$3,'owner')",
      [id, A.id, B.id],
    );
    return id;
  }

  async function connectAs(userId: string, orgId: string) {
    const c = new pg.Client({ connectionString: TEST_DB.app });
    await c.connect();
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
      [userId, orgId],
    );
    return c;
  }

  const activeOwners = async (orgId: string) =>
    (
      await su.query(
        "SELECT count(*)::int n FROM memberships WHERE organization_id = $1 AND role = 'owner' AND status = 'active'",
        [orgId],
      )
    ).rows[0].n;

  it.each([
    [
      "demote each other",
      "UPDATE memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2",
    ],
    ["remove each other", "DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2"],
  ])("two owners who %s at the same time cannot leave zero owners", async (_label, sql) => {
    const orgId = await orgWithTwoOwners();
    const c1 = await connectAs(A.id, orgId);
    const c2 = await connectAs(B.id, orgId);
    try {
      // Owner A changes B (not committed yet) ...
      await c1.query(sql, [orgId, B.id]);
      // ... while owner B changes A in a parallel transaction.
      const second = c2.query(sql, [orgId, A.id]).then(
        () => ({ ok: true as const }),
        (e: { code?: string }) => ({ ok: false as const, code: e.code }),
      );
      await new Promise((r) => setTimeout(r, 300)); // let the second statement reach the guard
      await c1.query("COMMIT");
      const outcome = await second;
      if (outcome.ok) await c2.query("COMMIT");
      else await c2.query("ROLLBACK");

      expect(outcome.ok).toBe(false); // the second change must be refused
      const code = outcome.ok ? undefined : outcome.code;
      expect(["23514", "42501"]).toContain(code); // last owner / no longer an owner
      expect(await activeOwners(orgId)).toBe(1);
    } finally {
      await c1.end().catch(() => {});
      await c2.end().catch(() => {});
    }
  });
});
