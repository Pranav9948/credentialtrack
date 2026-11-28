import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, attempt, count, hasTestDatabase } from "./test-db";

/**
 * Regression tests (Stage 5 review, finding 1): a SUSPENDED organization is blocked by
 * PostgreSQL itself - not only by the application's requireOrgPermission check. Members can
 * still see the organization row (so the app can show "Organization suspended") and their
 * own membership, but no other tenant data, and they can change nothing.
 * Runs as the restricted app role with direct SQL, bypassing all application checks.
 */
describe.skipIf(!hasTestDatabase)("suspended organizations are blocked by RLS (app role)", () => {
  let su: pg.Client;
  let pool: pg.Pool;
  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t59s-${run}-${label}`,
    email: `${label}.${run}@t59s.example`,
  });
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    learner: mk("learner"),
    invitee: mk("invitee"),
    pa: mk("pa"),
  };
  const S = { id: randomUUID(), slug: `t59s-${run}-org` };

  beforeAll(async () => {
    su = new pg.Client({ connectionString: TEST_DB.admin });
    await su.connect();
    pool = new pg.Pool({ connectionString: TEST_DB.app, max: 2 });
    for (const u of Object.values(U)) {
      await su.query(
        "INSERT INTO users (id, cognito_sub, email, name, is_platform_admin) VALUES ($1,$2,$3,'T59S',$4)",
        [u.id, u.sub, u.email, u === U.pa],
      );
    }
    await su.query(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T59S Org',$3)",
      [S.id, S.slug, U.owner.id],
    );
    await su.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner'), ($1,$3,'admin'), ($1,$4,'learner')",
      [S.id, U.owner.id, U.admin.id, U.learner.id],
    );
    await su.query(
      "INSERT INTO invitations (organization_id, email, role, expires_at) VALUES ($1,$2,'assessor', now() + interval '7 days')",
      [S.id, U.invitee.email],
    );
    await su.query(
      "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'organization.created')",
      [S.id, U.owner.id],
    );
    await su.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [S.id]);
  });

  afterAll(async () => {
    await su.query("DELETE FROM organizations WHERE id = $1", [S.id]);
    await su.query("DELETE FROM users WHERE cognito_sub LIKE $1", [`t59s-${run}-%`]);
    await su.end();
    await pool.end();
  });

  async function as<T>(user: keyof typeof U, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U[user].id, S.id],
      );
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }

  it("members still see the organization row (to show 'suspended') and their own membership", async () => {
    await as("owner", async (db) => {
      const { rows } = await db.query("SELECT status FROM organizations WHERE id = $1", [S.id]);
      expect(rows).toEqual([{ status: "suspended" }]);
      const own = await db.query(
        "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
        [S.id, U.owner.id],
      );
      expect(own.rows).toEqual([{ role: "owner" }]);
    });
  });

  it("even owners and admins cannot read other members, users, invitations or audit events", async () => {
    for (const user of ["owner", "admin"] as const) {
      await as(user, async (db) => {
        expect(
          await count(
            db,
            "SELECT * FROM memberships WHERE organization_id = $1 AND user_id <> $2",
            [S.id, U[user].id],
          ),
        ).toBe(0);
        expect(await count(db, "SELECT * FROM users WHERE id <> $1", [U[user].id])).toBe(0);
        expect(
          await count(db, "SELECT * FROM invitations WHERE organization_id = $1", [S.id]),
        ).toBe(0);
        expect(
          await count(db, "SELECT * FROM audit_events WHERE organization_id = $1", [S.id]),
        ).toBe(0);
      });
    }
  });

  it("nobody in the organization can change members, invitations, the organization or the audit log", async () => {
    await as("owner", async (db) => {
      expect(
        (
          await db.query(
            "UPDATE memberships SET role = 'assessor' WHERE organization_id = $1 AND user_id = $2",
            [S.id, U.learner.id],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await db.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
            S.id,
            U.learner.id,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        await attempt(
          db,
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
          [S.id, U.invitee.id],
        ),
      ).toMatchObject({ code: "42501" });
      expect(
        await attempt(
          db,
          "INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at) VALUES ($1,'x@t59s.example','learner',$2, now() + interval '1 day')",
          [S.id, U.owner.id],
        ),
      ).toMatchObject({ code: "42501" });
      expect(
        (
          await db.query("UPDATE invitations SET revoked_at = now() WHERE organization_id = $1", [
            S.id,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (await db.query("UPDATE organizations SET name = 'Renamed' WHERE id = $1", [S.id]))
          .rowCount,
      ).toBe(0);
      expect((await db.query("DELETE FROM organizations WHERE id = $1", [S.id])).rowCount).toBe(0);
      expect(
        await attempt(
          db,
          "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'membership.role_changed')",
          [S.id, U.owner.id],
        ),
      ).toMatchObject({ code: "42501" });
    });
  });

  it("an open invitation to a suspended organization cannot be seen or accepted", async () => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U.invitee.id, S.id],
      );
      expect(await count(db, "SELECT * FROM invitations")).toBe(0);
      expect(await count(db, "SELECT * FROM organizations WHERE id = $1", [S.id])).toBe(0);
      expect(
        await attempt(
          db,
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'assessor')",
          [S.id, U.invitee.id],
        ),
      ).toMatchObject({ code: "42501" });
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  });

  it("all data is kept and access returns on reactivation", async () => {
    await su.query("UPDATE organizations SET status = 'active' WHERE id = $1", [S.id]);
    try {
      await as("owner", async (db) => {
        expect(
          await count(db, "SELECT * FROM memberships WHERE organization_id = $1", [S.id]),
        ).toBe(3);
        expect(
          await count(db, "SELECT * FROM invitations WHERE organization_id = $1", [S.id]),
        ).toBe(1);
        expect(
          await count(db, "SELECT * FROM audit_events WHERE organization_id = $1", [S.id]),
        ).toBe(1);
      });
    } finally {
      await su.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [S.id]);
    }
  });

  it("a Platform Admin can still reactivate it", async () => {
    await as("pa", async (db) => {
      expect(
        (await db.query("UPDATE organizations SET status = 'active' WHERE id = $1", [S.id]))
          .rowCount,
      ).toBe(1);
    });
  });
});
