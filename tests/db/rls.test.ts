import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  INVITES,
  ORGS,
  TEST_DB,
  USERS,
  as,
  asApp,
  attempt,
  closePools,
  count,
  hasTestDatabase,
} from "./test-db";

/**
 * Tenant isolation and RBAC enforced BY POSTGRESQL (row-level security, triggers,
 * privileges). Every query runs as the restricted credentialtrack_app role.
 */
describe.skipIf(!hasTestDatabase)("PostgreSQL RLS (app role)", () => {
  afterAll(closePools);

  const NW = ORGS.northwind.id;
  const ACME = ORGS.acme.id;

  describe("fails closed without context", () => {
    it.each(["users", "organizations", "memberships", "invitations", "audit_events"])(
      "%s returns no rows when no context is set",
      async (table) => {
        await asApp({}, async (db) => {
          expect(await count(db, `SELECT * FROM ${table}`)).toBe(0);
        });
      },
    );

    it("an organization id alone (no user) shows nothing", async () => {
      await asApp({ orgId: NW }, async (db) => {
        expect(await count(db, "SELECT * FROM memberships")).toBe(0);
        expect(await count(db, "SELECT * FROM organizations")).toBe(0);
      });
    });

    it("cannot write anything without context", async () => {
      await asApp({}, async (db) => {
        const err = await attempt(
          db,
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')",
          [NW, USERS.nina.id],
        );
        expect(err?.code).toBe("42501");
        const upd = await db.query("UPDATE organizations SET name = 'x'");
        expect(upd.rowCount).toBe(0);
      });
    });

    it("context never leaks to the next transaction on the same connection", async () => {
      const client = new pg.Client({ connectionString: TEST_DB.app });
      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.user_id', $1, true)", [USERS.priya.id]);
        await client.query("COMMIT");
        const { rows } = await client.query("SELECT current_setting('app.user_id', true) AS v");
        expect(rows[0].v ?? "").toBe("");
        expect((await client.query("SELECT * FROM memberships")).rowCount).toBe(0);
      } finally {
        await client.end();
      }
    });
  });

  describe("tenant isolation (Priya, admin of Northwind)", () => {
    it("sees only Northwind", async () => {
      await asApp(as("priya", "northwind"), async (db) => {
        const orgs = await db.query("SELECT slug FROM organizations");
        expect(orgs.rows.map((r) => r.slug)).toEqual(["northwind"]);
        expect(await count(db, "SELECT * FROM memberships")).toBe(3);
        expect(
          await count(db, "SELECT * FROM memberships WHERE organization_id = $1", [ACME]),
        ).toBe(0);
        expect(
          await count(db, "SELECT * FROM audit_events WHERE organization_id = $1", [ACME]),
        ).toBe(0);
        expect(
          await count(db, "SELECT * FROM invitations WHERE organization_id = $1", [ACME]),
        ).toBe(0);
      });
    });

    it("sees users of Northwind only (not Acme's)", async () => {
      await asApp(as("priya", "northwind"), async (db) => {
        const { rows } = await db.query("SELECT email FROM users ORDER BY email");
        expect(rows.map((r) => r.email)).toEqual([
          USERS.casey.email,
          USERS.olivia.email,
          USERS.priya.email,
        ]);
      });
    });

    it("explicit filters and RLS agree: asking for Acme by id returns nothing", async () => {
      await asApp(as("priya", "northwind"), async (db) => {
        expect(await count(db, "SELECT * FROM organizations WHERE id = $1", [ACME])).toBe(0);
        expect(await count(db, "SELECT * FROM users WHERE id = $1", [USERS.sam.id])).toBe(0);
      });
    });
  });

  describe("forged organization context (Priya pretends to be in Acme)", () => {
    const ctx = as("priya", "acme");

    it("cannot read Acme data", async () => {
      await asApp(ctx, async (db) => {
        expect(
          await count(db, "SELECT * FROM memberships WHERE organization_id = $1", [ACME]),
        ).toBe(0);
        expect(await count(db, "SELECT * FROM organizations WHERE id = $1", [ACME])).toBe(0);
        expect(await count(db, "SELECT * FROM audit_events")).toBe(0);
        expect(await count(db, "SELECT * FROM invitations")).toBe(0);
      });
    });

    it("cannot change Acme data", async () => {
      await asApp(ctx, async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'admin')",
            [ACME, USERS.priya.id],
          ),
        ).toMatchObject({ code: "42501" });
        expect(
          await attempt(
            db,
            `INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at)
             VALUES ($1,'x@example.com','learner',$2, now() + interval '1 day')`,
            [ACME, USERS.priya.id],
          ),
        ).toMatchObject({ code: "42501" });
        expect(
          await attempt(
            db,
            "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'test.event')",
            [ACME, USERS.priya.id],
          ),
        ).toMatchObject({ code: "42501" });
        expect(
          (await db.query("UPDATE organizations SET name = 'Hacked' WHERE id = $1", [ACME]))
            .rowCount,
        ).toBe(0);
        expect(
          (await db.query("DELETE FROM memberships WHERE organization_id = $1", [ACME])).rowCount,
        ).toBe(0);
      });
    });
  });

  describe("roles inside an organization", () => {
    it("a learner sees only their own membership and cannot manage", async () => {
      await asApp(as("sam", "acme"), async (db) => {
        const { rows } = await db.query("SELECT user_id FROM memberships");
        expect(rows.map((r) => r.user_id)).toEqual([USERS.sam.id]);
        expect(await count(db, "SELECT * FROM users")).toBe(1); // only self
        expect(await count(db, "SELECT * FROM audit_events")).toBe(0);
        expect(
          await attempt(
            db,
            `INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at)
             VALUES ($1,'x@example.com','learner',$2, now() + interval '1 day')`,
            [ACME, USERS.sam.id],
          ),
        ).toMatchObject({ code: "42501" });
        expect(
          (
            await db.query("UPDATE memberships SET role = 'owner' WHERE user_id = $1", [
              USERS.sam.id,
            ])
          ).rowCount,
        ).toBe(0);
        expect(
          (await db.query("UPDATE organizations SET name = 'x' WHERE id = $1", [ACME])).rowCount,
        ).toBe(0);
      });
    });

    it("a coordinator can view members but not manage them", async () => {
      await asApp(as("casey", "northwind"), async (db) => {
        expect(await count(db, "SELECT * FROM memberships")).toBe(3);
        expect(
          (
            await db.query("UPDATE memberships SET role = 'learner' WHERE user_id = $1", [
              USERS.priya.id,
            ])
          ).rowCount,
        ).toBe(0);
        expect(await count(db, "SELECT * FROM invitations")).toBe(0);
      });
    });
  });

  describe("owner protection", () => {
    it("an admin cannot grant, change or remove the owner role", async () => {
      await asApp(as("priya", "northwind"), async (db) => {
        expect(
          await attempt(db, "UPDATE memberships SET role = 'owner' WHERE user_id = $1", [
            USERS.casey.id,
          ]),
        ).toMatchObject({ message: expect.stringMatching(/Only an owner can grant/) });
        expect(
          await attempt(db, "UPDATE memberships SET role = 'admin' WHERE user_id = $1", [
            USERS.olivia.id,
          ]),
        ).toMatchObject({ message: expect.stringMatching(/Only an owner can change or remove/) });
        expect(
          await attempt(db, "DELETE FROM memberships WHERE user_id = $1", [USERS.olivia.id]),
        ).toMatchObject({ message: expect.stringMatching(/Only an owner can change or remove/) });
        // Non-owner changes are fine for an admin.
        expect(
          (
            await db.query("UPDATE memberships SET role = 'assessor' WHERE user_id = $1", [
              USERS.casey.id,
            ])
          ).rowCount,
        ).toBe(1);
      });
    });

    it("an organization always keeps at least one active owner", async () => {
      await asApp(as("olivia", "northwind"), async (db) => {
        const lastOwner = /at least one active owner/;
        expect(
          await attempt(db, "UPDATE memberships SET role = 'admin' WHERE user_id = $1", [
            USERS.olivia.id,
          ]),
        ).toMatchObject({ code: "23514", message: expect.stringMatching(lastOwner) });
        expect(
          await attempt(db, "UPDATE memberships SET status = 'disabled' WHERE user_id = $1", [
            USERS.olivia.id,
          ]),
        ).toMatchObject({ code: "23514" });
        expect(
          await attempt(db, "DELETE FROM memberships WHERE user_id = $1", [USERS.olivia.id]),
        ).toMatchObject({ code: "23514" });
        // With a second owner, Olivia may step down.
        expect(
          (
            await db.query("UPDATE memberships SET role = 'owner' WHERE user_id = $1", [
              USERS.priya.id,
            ])
          ).rowCount,
        ).toBe(1);
        expect(
          (await db.query("DELETE FROM memberships WHERE user_id = $1", [USERS.olivia.id]))
            .rowCount,
        ).toBe(1);
      });
    });

    it("members cannot be moved to another organization or user", async () => {
      await asApp(as("olivia", "northwind"), async (db) => {
        const err = await attempt(
          db,
          "UPDATE memberships SET organization_id = $1 WHERE user_id = $2",
          [ACME, USERS.casey.id],
        );
        expect(err?.code).toBe("42501"); // column not updatable by the app role
      });
    });
  });

  describe("creating an organization (any signed-in user becomes owner)", () => {
    const newOrg = "00000000-0000-4000-8000-000000009001";

    it("creator inserts the organization, then becomes its first owner", async () => {
      await asApp({ userId: USERS.nina.id, orgId: newOrg }, async (db) => {
        await db.query(
          "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,'nina-training','Nina Training',$2)",
          [newOrg, USERS.nina.id],
        );
        expect(await count(db, "SELECT * FROM organizations WHERE id = $1", [newOrg])).toBe(0); // not a member yet
        await db.query(
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')",
          [newOrg, USERS.nina.id],
        );
        expect(await count(db, "SELECT * FROM organizations WHERE id = $1", [newOrg])).toBe(1);
      });
    });

    it("the creator path works only once, only for the creator", async () => {
      await asApp({ userId: USERS.nina.id, orgId: newOrg }, async (db) => {
        await db.query(
          "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,'nina-training','Nina Training',$2)",
          [newOrg, USERS.nina.id],
        );
        await db.query(
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')",
          [newOrg, USERS.nina.id],
        );
      });
      // Sam cannot claim ownership of an organization someone else created.
      await asApp(as("sam"), async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')",
            [NW, USERS.sam.id],
          ),
        ).toMatchObject({ code: "42501" });
      });
    });

    it("cannot create an organization on behalf of someone else, or already suspended", async () => {
      await asApp(as("nina"), async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO organizations (slug, name, created_by_user_id) VALUES ('x-org','X',$1)",
            [USERS.sam.id],
          ),
        ).toMatchObject({ code: "42501" });
        expect(
          await attempt(
            db,
            "INSERT INTO organizations (slug, name, created_by_user_id, status) VALUES ('x-org','X',$1,'suspended')",
            [USERS.nina.id],
          ),
        ).toMatchObject({ code: "42501" });
      });
    });

    it("validates slugs and keeps them unique regardless of case", async () => {
      await asApp(as("nina"), async (db) => {
        const insert = (slug: string) =>
          attempt(
            db,
            "INSERT INTO organizations (slug, name, created_by_user_id) VALUES ($1,'X',$2)",
            [slug, USERS.nina.id],
          );
        expect(await insert("Bad Slug")).toMatchObject({ code: "23514" });
        expect(await insert("NorthWind-2")).toMatchObject({ code: "23514" }); // uppercase
        expect(await insert("-edge")).toMatchObject({ code: "23514" });
        expect(await insert("ab")).toMatchObject({ code: "23514" }); // too short
        expect(await insert("a--b")).toMatchObject({ code: "23514" });
        expect(await insert("northwind")).toMatchObject({ code: "23505" }); // taken
      });
    });
  });

  describe("invitations", () => {
    it("the invitee sees only their own open invitations", async () => {
      await asApp(as("nina"), async (db) => {
        const { rows } = await db.query("SELECT id FROM invitations");
        expect(rows.map((r) => r.id)).toEqual([INVITES.ninaNorthwind]); // expired one hidden
      });
    });

    it("accepting joins with exactly the invited role and closes the invitation", async () => {
      await asApp({ userId: USERS.nina.id, orgId: NW }, async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'admin')",
            [NW, USERS.nina.id],
          ),
        ).toMatchObject({ code: "42501" });
        await db.query(
          "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'assessor')",
          [NW, USERS.nina.id],
        );
        expect(await count(db, "SELECT * FROM organizations WHERE id = $1", [NW])).toBe(1);
        expect(await count(db, "SELECT * FROM invitations WHERE accepted_at IS NULL")).toBe(0); // closed
      });
    });

    it("expired invitations and other people's invitations cannot be used", async () => {
      await asApp(as("nina"), async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
            [ACME, USERS.nina.id],
          ),
        ).toMatchObject({ code: "42501" });
      });
      await asApp(as("sam"), async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'assessor')",
            [NW, USERS.sam.id],
          ),
        ).toMatchObject({ code: "42501" });
      });
    });

    it("admins invite (not owners), for at most 30 days, as themselves", async () => {
      await asApp(as("priya", "northwind"), async (db) => {
        const invite = (role: string, by: string, days: number) =>
          attempt(
            db,
            `INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at) VALUES ($1,'new.person@example.com',$2,$3, now() + make_interval(days => $4))`,
            [NW, role, by, days],
          );
        expect(await invite("owner", USERS.priya.id, 7)).toMatchObject({
          message: expect.stringMatching(/Only an owner can invite/),
        });
        expect(await invite("learner", USERS.priya.id, 60)).toMatchObject({ code: "23514" });
        expect(await invite("learner", USERS.olivia.id, 7)).toMatchObject({ code: "42501" }); // pretending to be Olivia
        expect(await invite("learner", USERS.priya.id, 7)).toBeNull();
      });
    });
  });

  describe("users and Platform Admin", () => {
    it("sign-in can create/update only your own row, never as Platform Admin", async () => {
      await asApp({ cognitoSub: "sub-brand-new" }, async (db) => {
        const insert = (sub: string, admin: boolean) =>
          attempt(
            db,
            "INSERT INTO users (cognito_sub, email, name, is_platform_admin) VALUES ($1,'new@example.com','New',$2)",
            [sub, admin],
          );
        expect(await insert("sub-brand-new", true)).toMatchObject({ code: "42501" });
        expect(await insert("sub-someone-else", false)).toMatchObject({ code: "42501" });
        expect(await insert("sub-brand-new", false)).toBeNull();
        expect(await count(db, "SELECT * FROM users")).toBe(1); // sees only itself
      });
    });

    it("nobody can make themselves Platform Admin or edit other users", async () => {
      await asApp(as("priya", "northwind"), async (db) => {
        expect(
          await attempt(db, "UPDATE users SET is_platform_admin = true WHERE id = $1", [
            USERS.priya.id,
          ]),
        ).toMatchObject({ code: "42501" });
        expect(
          (await db.query("UPDATE users SET name = 'x' WHERE id = $1", [USERS.olivia.id])).rowCount,
        ).toBe(0);
        expect(
          (await db.query("UPDATE users SET name = 'Priya A.' WHERE id = $1", [USERS.priya.id]))
            .rowCount,
        ).toBe(1);
      });
    });

    it("Platform Admin sees all organizations and can suspend one", async () => {
      await asApp(as("pat"), async (db) => {
        // Both tenants (other test files may add organizations in parallel, so not an exact count).
        const { rows } = await db.query("SELECT id FROM organizations WHERE id = ANY($1)", [
          [NW, ACME],
        ]);
        expect(rows).toHaveLength(2);
        expect(
          (await db.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [ACME]))
            .rowCount,
        ).toBe(1);
      });
    });

    it("an owner cannot suspend or reactivate their own organization", async () => {
      await asApp(as("olivia", "northwind"), async (db) => {
        expect(
          await attempt(db, "UPDATE organizations SET status = 'suspended' WHERE id = $1", [NW]),
        ).toMatchObject({ message: expect.stringMatching(/Only a platform admin/) });
        expect(
          (
            await db.query("UPDATE organizations SET name = 'Northwind Academy' WHERE id = $1", [
              NW,
            ])
          ).rowCount,
        ).toBe(1);
      });
    });
  });

  describe("audit events", () => {
    it("members append events as themselves; the log cannot be edited or deleted", async () => {
      await asApp(as("priya", "northwind"), async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'membership.role_changed')",
            [NW, USERS.priya.id],
          ),
        ).toBeNull();
        expect(
          await attempt(
            db,
            "INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES ($1,$2,'membership.role_changed')",
            [NW, USERS.olivia.id],
          ),
        ).toMatchObject({ code: "42501" });
        expect(await attempt(db, "UPDATE audit_events SET action = 'x.y'")).toMatchObject({
          code: "42501",
        });
        expect(await attempt(db, "DELETE FROM audit_events")).toMatchObject({ code: "42501" });
      });
    });
  });

  describe("database roles", () => {
    it("the migration owner sees no tenant rows (RLS is forced)", async () => {
      const owner = new pg.Client({ connectionString: TEST_DB.migration });
      await owner.connect();
      try {
        expect((await owner.query("SELECT * FROM memberships")).rowCount).toBe(0);
        expect((await owner.query("SELECT * FROM users")).rowCount).toBe(0);
      } finally {
        await owner.end();
      }
    });

    it("the app role cannot switch off RLS or switch roles", async () => {
      await asApp({}, async (db) => {
        expect(
          await attempt(db, "ALTER TABLE memberships DISABLE ROW LEVEL SECURITY"),
        ).toMatchObject({ code: "42501" });
        expect(await attempt(db, "SET ROLE credentialtrack_rls")).toMatchObject({ code: "42501" });
        expect(await attempt(db, "SET ROLE credentialtrack_owner")).toMatchObject({
          code: "42501",
        });
      });
    });
  });
});
