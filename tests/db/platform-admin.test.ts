import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORGS, TEST_DB, hasTestDatabase } from "./test-db";

const exec = promisify(execFile);

/**
 * Platform Admin (Step 5.7) against the real test database, as the restricted app role.
 * Isolated synthetic users/organizations, removed afterwards.
 */
describe.skipIf(!hasTestDatabase)("Platform Admin (app role, real database)", () => {
  let pa: typeof import("@/server/authz/platform-admin");
  let adminOrgs: typeof import("@/server/admin/organizations");
  let members: typeof import("@/server/orgs/members");
  let access: typeof import("@/server/authz/org-access");
  let orgs: typeof import("@/server/orgs/organizations");
  let ctx: typeof import("@/server/db/context");
  let schema: typeof import("@/server/db/schema");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let su: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string, verified = true) => ({
    id: randomUUID(),
    sub: `t57-${run}-${label}`,
    email: verified ? `${label}.${run}@t57.example` : null,
    name: `T57 ${label}`,
  });
  const U = {
    admin: mk("admin"),
    normal: mk("normal"),
    provider: mk("provider"),
    member: mk("member"),
    ownerX: mk("ownerx"),
    grantee: mk("grantee"),
    unverified: mk("unverified", false),
  };
  const X = { id: randomUUID(), slug: `t57-${run}-x`, name: "T57 X Training" };
  const slug = (label: string) => `t57-${run}-${label}`;
  const q = (sql: string, params: unknown[] = []) => su.query(sql, params);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    pa = await import("@/server/authz/platform-admin");
    adminOrgs = await import("@/server/admin/organizations");
    members = await import("@/server/orgs/members");
    access = await import("@/server/authz/org-access");
    orgs = await import("@/server/orgs/organizations");
    ctx = await import("@/server/db/context");
    schema = await import("@/server/db/schema");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    su = new pg.Client({ connectionString: TEST_DB.admin });
    await su.connect();
    for (const u of Object.values(U)) {
      await q(
        "INSERT INTO users (id, cognito_sub, email, name, is_platform_admin) VALUES ($1,$2,$3,$4,$5)",
        [u.id, u.sub, u.email, u.name, u === U.admin],
      );
    }
    await q("INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)", [
      X.id,
      X.slug,
      X.name,
      U.ownerX.id,
    ]);
    await q(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner'), ($1,$3,'learner')",
      [X.id, U.ownerX.id, U.member.id],
    );
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE slug::text LIKE $1", [`t57-${run}-%`]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t57-${run}-%`]);
    await su.end();
    await client.getDb().$client.end();
  });

  type Key = keyof typeof U;
  const sessionFor = (u: Key) =>
    helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email ?? "", name: U[u].name, dbUserId: U[u].id },
    });
  const asAdmin = () => ({
    user: { id: U.admin.id, sub: U.admin.sub, email: U.admin.email!, name: U.admin.name },
  });
  /** A NORMAL user pretending to be an admin (calling admin functions directly). */
  const forged = (u: Key) => ({
    user: { id: U[u].id, sub: U[u].sub, email: U[u].email ?? "", name: U[u].name },
  });
  const auditFor = async (orgId: string, action: string) =>
    (
      await q(
        "SELECT actor_user_id, details FROM audit_events WHERE organization_id = $1 AND action = $2 ORDER BY created_at",
        [orgId, action],
      )
    ).rows;
  const statusOf = async (orgId: string) =>
    (await q("SELECT status FROM organizations WHERE id = $1", [orgId])).rows[0]?.status;

  // --------------------------------------------------------------------- access
  describe("access to /admin", () => {
    it("is decided by the database flag only", async () => {
      expect(await pa.isPlatformAdmin(U.admin.id)).toBe(true);
      expect(await pa.isPlatformAdmin(U.normal.id)).toBe(false);
      expect(await pa.isPlatformAdmin(randomUUID())).toBe(false);
    });

    it("admins get in; normal users, signed-out users and old sessions do not", async () => {
      expect((await pa.evaluatePlatformAdmin(sessionFor("admin"))).status).toBe("ok");
      expect((await pa.evaluatePlatformAdmin(sessionFor("normal"))).status).toBe("not-admin");
      expect((await pa.evaluatePlatformAdmin(null)).status).toBe("unauthenticated");
      expect((await pa.evaluatePlatformAdmin(helpers.makeSession())).status).toBe("stale-session");
    });

    it("a revoked flag takes effect on the very next request (nothing cached in the session)", async () => {
      const session = sessionFor("grantee");
      await q("UPDATE users SET is_platform_admin = true WHERE id = $1", [U.grantee.id]);
      expect((await pa.evaluatePlatformAdmin(session)).status).toBe("ok");
      await q("UPDATE users SET is_platform_admin = false WHERE id = $1", [U.grantee.id]);
      expect((await pa.evaluatePlatformAdmin(session)).status).toBe("not-admin");
    });
  });

  // ---------------------------------------------------------------- listing
  describe("listing organizations", () => {
    it("an admin sees every organization with its active member count", async () => {
      const list = await adminOrgs.listAllOrganizations(asAdmin());
      const ids = list.map((o) => o.id);
      expect(ids).toEqual(expect.arrayContaining([ORGS.northwind.id, ORGS.acme.id, X.id]));
      expect(list.find((o) => o.id === X.id)).toMatchObject({
        slug: X.slug,
        status: "active",
        memberCount: 2,
      });
    });

    it("defense in depth: a normal user calling it directly sees only their own organizations", async () => {
      const list = await adminOrgs.listAllOrganizations(forged("member"));
      expect(list.map((o) => o.id)).toEqual([X.id]);
      expect(await adminOrgs.listAllOrganizations(forged("normal"))).toEqual([]);
    });
  });

  // ------------------------------------------------------- create for a provider
  describe("creating an organization for a provider", () => {
    it("creates the org with an OWNER invitation; the admin does not become a member; audited", async () => {
      const created = await adminOrgs.createOrganizationForProvider(asAdmin(), {
        name: "T57 Provider Academy",
        slug: slug("provider"),
        ownerEmail: U.provider.email!,
      });

      expect(await statusOf(created.id)).toBe("active");
      expect(
        (
          await q("SELECT count(*)::int n FROM memberships WHERE organization_id = $1", [
            created.id,
          ])
        ).rows[0].n,
      ).toBe(0);
      const [inv] = (
        await q(
          "SELECT email, role, invited_by_user_id FROM invitations WHERE organization_id = $1",
          [created.id],
        )
      ).rows;
      expect(inv).toEqual({
        email: U.provider.email,
        role: "owner",
        invited_by_user_id: U.admin.id,
      });
      expect(await auditFor(created.id, "organization.created")).toEqual([
        {
          actor_user_id: U.admin.id,
          details: { name: "T57 Provider Academy", slug: slug("provider"), by: "platform_admin" },
        },
      ]);
      expect(await auditFor(created.id, "invitation.created")).toEqual([
        {
          actor_user_id: U.admin.id,
          details: { email: U.provider.email, role: "owner", by: "platform_admin" },
        },
      ]);

      // The admin has no member access to the new organization.
      expect(
        (await access.evaluateOrgAccess(sessionFor("admin"), slug("provider"), "org:view")).status,
      ).toBe("not-found");

      // The provider accepts with their verified email and becomes owner.
      const [mine] = await members.listMyInvitations(U.provider.id);
      expect(mine).toMatchObject({ role: "owner", org: { id: created.id } });
      await members.acceptInvitation(U.provider.id, mine.id);
      expect(
        await access.evaluateOrgAccess(sessionFor("provider"), slug("provider"), "members:manage"),
      ).toMatchObject({ status: "ok", role: "owner" });
    });

    it("rejects a taken slug and saves nothing", async () => {
      await expect(
        adminOrgs.createOrganizationForProvider(asAdmin(), {
          name: "Dup",
          slug: "northwind",
          ownerEmail: `dup.${run}@t57.example`,
        }),
      ).rejects.toBeInstanceOf(orgs.SlugTakenError);
      expect(
        (await q("SELECT 1 FROM invitations WHERE email = $1", [`dup.${run}@t57.example`]))
          .rowCount,
      ).toBe(0);
    });

    it("a normal user cannot do this, even calling the function directly", async () => {
      await expect(
        adminOrgs.createOrganizationForProvider(forged("normal"), {
          name: "Nope",
          slug: slug("nope"),
          ownerEmail: `nope.${run}@t57.example`,
        }),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      expect(
        (await q("SELECT 1 FROM organizations WHERE slug = $1", [slug("nope")])).rowCount,
      ).toBe(0);
    });

    it("validates name, slug and owner email on the server", () => {
      const ok = { name: "Fine", slug: "fine-org", ownerEmail: "owner@provider.example" };
      expect(adminOrgs.providerOrgSchema.safeParse(ok).success).toBe(true);
      expect(adminOrgs.providerOrgSchema.safeParse({ ...ok, slug: "Bad Slug" }).success).toBe(
        false,
      );
      expect(adminOrgs.providerOrgSchema.safeParse({ ...ok, slug: "admin" }).success).toBe(false);
      expect(adminOrgs.providerOrgSchema.safeParse({ ...ok, ownerEmail: "nope" }).success).toBe(
        false,
      );
    });
  });

  // ------------------------------------------------------ suspend / reactivate
  describe("suspending and reactivating", () => {
    it("suspension blocks members, keeps all data, and is audited; reactivation restores access", async () => {
      const before = (
        await q("SELECT count(*)::int n FROM memberships WHERE organization_id = $1", [X.id])
      ).rows[0].n;
      expect(
        (await access.evaluateOrgAccess(sessionFor("member"), X.slug, "org:view")).status,
      ).toBe("ok");

      await adminOrgs.setOrganizationStatus(asAdmin(), X.id, "suspended");
      expect(await statusOf(X.id)).toBe("suspended");
      expect(
        (await access.evaluateOrgAccess(sessionFor("member"), X.slug, "org:view")).status,
      ).toBe("suspended");
      expect(
        (await access.evaluateOrgAccess(sessionFor("ownerX"), X.slug, "org:view")).status,
      ).toBe("suspended");
      expect(
        (await q("SELECT count(*)::int n FROM memberships WHERE organization_id = $1", [X.id]))
          .rows[0].n,
      ).toBe(before);
      expect((await auditFor(X.id, "organization.suspended")).at(-1)).toEqual({
        actor_user_id: U.admin.id,
        details: { from: "active", to: "suspended", by: "platform_admin" },
      });

      await expect(adminOrgs.setOrganizationStatus(asAdmin(), X.id, "suspended")).rejects.toThrow(
        /Already suspended/,
      );

      await adminOrgs.setOrganizationStatus(asAdmin(), X.id, "active");
      expect(
        (await access.evaluateOrgAccess(sessionFor("member"), X.slug, "org:view")).status,
      ).toBe("ok");
      expect((await auditFor(X.id, "organization.reactivated")).at(-1)).toEqual({
        actor_user_id: U.admin.id,
        details: { from: "suspended", to: "active", by: "platform_admin" },
      });
    });

    it("an owner cannot suspend their own organization (the database refuses)", async () => {
      await expect(
        adminOrgs.setOrganizationStatus(forged("ownerX"), X.id, "suspended"),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      expect(await statusOf(X.id)).toBe("active");
    });

    it("unknown or invalid organization ids are refused", async () => {
      await expect(
        adminOrgs.setOrganizationStatus(asAdmin(), randomUUID(), "suspended"),
      ).rejects.toThrow(/not found/);
      await expect(
        adminOrgs.setOrganizationStatus(asAdmin(), "not-a-uuid", "suspended"),
      ).rejects.toThrow();
    });
  });

  // ----------------------------------------------------------- member lists
  describe("viewing member lists", () => {
    it("an admin can view an organization's members (read-only), and the view is audited", async () => {
      const detail = await adminOrgs.viewOrganizationMembers(asAdmin(), X.id);
      expect(detail?.org).toMatchObject({ id: X.id, slug: X.slug });
      expect(detail?.members.map((m) => [m.email, m.role]).sort()).toEqual(
        [
          [U.member.email, "learner"],
          [U.ownerX.email, "owner"],
        ].sort(),
      );
      expect((await auditFor(X.id, "admin.members_viewed")).at(-1)).toEqual({
        actor_user_id: U.admin.id,
        details: { memberCount: 2 },
      });
    });

    it("non-admins get nothing (and no audit event is written for them)", async () => {
      const before = (await auditFor(X.id, "admin.members_viewed")).length;
      expect(await adminOrgs.viewOrganizationMembers(forged("normal"), X.id)).toBeNull();
      expect((await auditFor(X.id, "admin.members_viewed")).length).toBe(before);
    });

    it("unknown or malformed ids return nothing", async () => {
      expect(await adminOrgs.viewOrganizationMembers(asAdmin(), randomUUID())).toBeNull();
      expect(await adminOrgs.viewOrganizationMembers(asAdmin(), "x")).toBeNull();
    });

    it("an admin has no member access to organization pages (no silent tenant access)", async () => {
      expect((await access.evaluateOrgAccess(sessionFor("admin"), X.slug, "org:view")).status).toBe(
        "not-found",
      );
      expect(
        (await access.evaluateOrgAccess(sessionFor("admin"), "northwind", "org:view")).status,
      ).toBe("not-found");
    });
  });

  // ------------------------------------------------------------ granting the flag
  describe("granting Platform Admin", () => {
    const script = (...args: string[]) =>
      exec("node", ["scripts/db/grant-admin.mts", ...args], {
        env: { ...process.env, CT_ADMIN_SCRIPT_DATABASE: "credentialtrack_test" },
      }).then(
        (r) => ({ code: 0, out: r.stdout + r.stderr }),
        (e: { code: number; stdout: string; stderr: string }) => ({
          code: e.code,
          out: e.stdout + e.stderr,
        }),
      );
    const flag = async (u: Key) =>
      (await q("SELECT is_platform_admin f FROM users WHERE id = $1", [U[u].id])).rows[0].f;

    it("only the CLI script can grant and revoke it", async () => {
      expect(await script("--grant", "--email", U.grantee.email!)).toMatchObject({
        code: 0,
        out: expect.stringMatching(/Granted/),
      });
      expect(await flag("grantee")).toBe(true);
      expect(await script("--revoke", "--email", U.grantee.email!.toUpperCase())).toMatchObject({
        code: 0,
        out: expect.stringMatching(/Revoked/),
      });
      expect(await flag("grantee")).toBe(false);
    });

    it("refuses unknown and unverified emails, and bad usage", async () => {
      expect((await script("--grant", "--email", `nobody.${run}@t57.example`)).code).toBe(1);
      expect((await script("--grant", "--email", `unverified.${run}@t57.example`)).code).toBe(1); // email not stored
      expect(await flag("unverified")).toBe(false);
      expect((await script("--grant")).code).toBe(2);
    });

    it("the web app's database role can never set it, not even as an admin", async () => {
      await expect(
        ctx.withDbContext({ userId: U.admin.id }, (tx) =>
          tx
            .update(schema.users)
            .set({ isPlatformAdmin: true })
            .where(eq(schema.users.id, U.normal.id)),
        ),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      expect(await flag("normal")).toBe(false);
    });
  });
});
