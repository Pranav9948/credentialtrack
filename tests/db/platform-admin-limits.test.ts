import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, attempt, count, hasTestDatabase } from "./test-db";

/**
 * Regression tests (Stage 5 review, finding 2): at the DATABASE level a Platform Admin can do
 * exactly what the admin pages need - and nothing more. Direct SQL as the restricted app
 * role, with the admin's own user id (as the application would set it).
 */
describe.skipIf(!hasTestDatabase)("Platform Admin database limits (app role)", () => {
  let su: pg.Client;
  let pool: pg.Pool;
  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t59p-${run}-${label}`,
    email: `${label}.${run}@t59p.example`,
  });
  const U = { pa: mk("pa"), owner: mk("owner"), learner: mk("learner"), outsider: mk("outsider") };
  const T = { id: randomUUID(), slug: `t59p-${run}-tenant` }; // a normal tenant with members
  const E = { id: randomUUID(), slug: `t59p-${run}-empty` }; // created by the admin, no members yet

  beforeAll(async () => {
    su = new pg.Client({ connectionString: TEST_DB.admin });
    await su.connect();
    pool = new pg.Pool({ connectionString: TEST_DB.app, max: 2 });
    for (const u of Object.values(U)) {
      await su.query(
        "INSERT INTO users (id, cognito_sub, email, name, is_platform_admin) VALUES ($1,$2,$3,'T59P',$4)",
        [u.id, u.sub, u.email, u === U.pa],
      );
    }
    await su.query(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T59P Tenant',$3), ($4,$5,'T59P Empty',$6)",
      [T.id, T.slug, U.owner.id, E.id, E.slug, U.pa.id],
    );
    await su.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner'), ($1,$3,'learner')",
      [T.id, U.owner.id, U.learner.id],
    );
    await su.query(
      "INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at) VALUES ($1,'tenant.invite@t59p.example','assessor',$2, now() + interval '7 days')",
      [T.id, U.owner.id],
    );
    await su.query(
      "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'membership.role_changed')",
      [T.id, U.owner.id],
    );
  });

  afterAll(async () => {
    await su.query("DELETE FROM organizations WHERE slug::text LIKE $1", [`t59p-${run}-%`]);
    await su.query("DELETE FROM users WHERE cognito_sub LIKE $1", [`t59p-${run}-%`]);
    await su.end();
    await pool.end();
  });

  async function asAdmin<T>(
    orgId: string | null,
    fn: (db: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U.pa.id, orgId ?? ""],
      );
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }

  // ------------------------------------------------------------------ still allowed
  describe("intended capabilities still work", () => {
    it("sees every organization row, with member counts only", async () => {
      await asAdmin(null, async (db) => {
        const { rows } = await db.query(
          "SELECT id, app.admin_member_count(id) AS n FROM organizations WHERE id = ANY($1) ORDER BY slug",
          [[T.id, E.id]],
        );
        expect(rows).toEqual([
          { id: E.id, n: 0 },
          { id: T.id, n: 2 },
        ]);
      });
    });

    it("member counts are not available to normal users", async () => {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("SELECT set_config('app.user_id', $1, true)", [U.owner.id]);
        expect(
          (await db.query("SELECT app.admin_member_count($1) AS n", [T.id])).rows[0].n,
        ).toBeNull();
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    });

    it("views one organization's members (with names/emails) only in that organization's context", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          await count(db, "SELECT * FROM memberships WHERE organization_id = $1", [T.id]),
        ).toBe(2);
        expect(
          await count(db, "SELECT * FROM users WHERE id = ANY($1)", [[U.owner.id, U.learner.id]]),
        ).toBe(2);
        expect(await count(db, "SELECT * FROM users WHERE id = $1", [U.outsider.id])).toBe(0);
      });
    });

    it("creates an owner invitation for an organization it created that has no members", async () => {
      await asAdmin(E.id, async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at) VALUES ($1,'provider@t59p.example','owner',$2, now() + interval '14 days')",
            [E.id, U.pa.id],
          ),
        ).toBeNull();
        expect(
          await count(db, "SELECT * FROM invitations WHERE organization_id = $1", [E.id]),
        ).toBe(1); // its own
      });
    });

    it("suspends and reactivates, and records admin audit events", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          (await db.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [T.id]))
            .rowCount,
        ).toBe(1);
        expect(
          (await db.query("UPDATE organizations SET status = 'active' WHERE id = $1", [T.id]))
            .rowCount,
        ).toBe(1);
        expect(
          await attempt(
            db,
            "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'organization.suspended')",
            [T.id, U.pa.id],
          ),
        ).toBeNull();
        expect(
          await attempt(
            db,
            "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'admin.members_viewed')",
            [T.id, U.pa.id],
          ),
        ).toBeNull();
      });
    });
  });

  // ------------------------------------------------------------------ now refused
  describe("cannot exceed intended access", () => {
    it("cannot add itself (or anyone) as a member or owner", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')",
            [T.id, U.pa.id],
          ),
        ).toMatchObject({ code: "42501" });
        expect(
          await attempt(
            db,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
            [T.id, U.outsider.id],
          ),
        ).toMatchObject({ code: "42501" });
      });
    });

    it("cannot change roles or remove members", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          (
            await db.query(
              "UPDATE memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2",
              [T.id, U.learner.id],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (await db.query("DELETE FROM memberships WHERE organization_id = $1", [T.id])).rowCount,
        ).toBe(0);
      });
    });

    it("cannot read any organization's audit log (compliance data)", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          await count(db, "SELECT * FROM audit_events WHERE organization_id = $1", [T.id]),
        ).toBe(0);
      });
      await asAdmin(null, async (db) => {
        expect(await count(db, "SELECT * FROM audit_events")).toBe(0);
      });
    });

    it("cannot read, revoke or delete a tenant's invitations", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          await count(db, "SELECT * FROM invitations WHERE organization_id = $1", [T.id]),
        ).toBe(0);
        expect(
          (
            await db.query("UPDATE invitations SET revoked_at = now() WHERE organization_id = $1", [
              T.id,
            ])
          ).rowCount,
        ).toBe(0);
        expect(
          (await db.query("DELETE FROM invitations WHERE organization_id = $1", [T.id])).rowCount,
        ).toBe(0);
      });
    });

    it("cannot invite into an organization that already has members, or for a non-owner role", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at) VALUES ($1,'x@t59p.example','owner',$2, now() + interval '1 day')",
            [T.id, U.pa.id],
          ),
        ).toMatchObject({ code: "42501" });
      });
      await asAdmin(E.id, async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at) VALUES ($1,'y@t59p.example','learner',$2, now() + interval '1 day')",
            [E.id, U.pa.id],
          ),
        ).toMatchObject({ code: "42501" });
      });
    });

    it("cannot see memberships or users without the organization's context", async () => {
      await asAdmin(null, async (db) => {
        expect(
          await count(db, "SELECT * FROM memberships WHERE organization_id = $1", [T.id]),
        ).toBe(0);
        expect(
          await count(db, "SELECT * FROM users WHERE id = ANY($1)", [[U.owner.id, U.learner.id]]),
        ).toBe(0);
      });
    });

    it("cannot rename an organization, change its URL, or delete it", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          await attempt(db, "UPDATE organizations SET name = 'Renamed by admin' WHERE id = $1", [
            T.id,
          ]),
        ).toMatchObject({ code: "42501" });
        expect(
          await attempt(db, "UPDATE organizations SET slug = $2 WHERE id = $1", [
            T.id,
            `t59p-${run}-moved`,
          ]),
        ).toMatchObject({ code: "42501" });
        expect((await db.query("DELETE FROM organizations WHERE id = $1", [T.id])).rowCount).toBe(
          0,
        );
      });
    });

    it("can only write the admin audit event types", async () => {
      await asAdmin(T.id, async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'membership.role_changed')",
            [T.id, U.pa.id],
          ),
        ).toMatchObject({ code: "42501" });
        expect(
          await attempt(
            db,
            "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'organization.suspended')",
            [T.id, U.owner.id],
          ),
        ).toMatchObject({ code: "42501" }); // not as someone else
      });
    });

    it("is not treated as an owner by the owner-protection guard", async () => {
      // Even via a policy path, the guard must not count a Platform Admin as an owner.
      const { rows } = await su.query(
        "SELECT position('is_platform_admin' in prosrc) > 0 AS uses FROM pg_proc WHERE proname = 'memberships_guard'",
      );
      expect(rows[0].uses).toBe(false);
    });
  });
});
