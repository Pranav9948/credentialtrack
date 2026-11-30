import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Staff management (Stage 7.2) against the real test database, as the restricted app role.
 * The Staff page reuses the Stage 5 services; these tests check the staff view (staff only,
 * no learners, no other organization) and that invite / role change / removal behave exactly
 * as before when used from it.
 */
describe.skipIf(!hasTestDatabase)("staff management (app role, real database)", () => {
  let staff: typeof import("@/server/orgs/staff");
  let members: typeof import("@/server/orgs/members");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t72-${run}-${label}`,
    email: `${label}.${run}@t72.example`,
    name: `T72 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    owner2: mk("owner2"),
    admin: mk("admin"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    learner: mk("learner"),
    target: mk("target"),
    removable: mk("removable"),
    otherOwner: mk("otherowner"),
    otherStaff: mk("otherstaff"),
  };
  const A = { id: randomUUID(), slug: `t72-${run}-a`, name: "T72 Alpha Academy" };
  const B = { id: randomUUID(), slug: `t72-${run}-b`, name: "T72 Beta Training" };

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    staff = await import("@/server/orgs/staff");
    members = await import("@/server/orgs/members");
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4), ($5,$6,$7,$8)",
      [A.id, A.slug, A.name, U.owner.id, B.id, B.slug, B.name, U.otherOwner.id],
    );
    const add = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        org,
        user,
        role,
      ]);
    await add(A.id, U.owner.id, "owner");
    await add(A.id, U.owner2.id, "owner");
    await add(A.id, U.admin.id, "admin");
    await add(A.id, U.coord.id, "coordinator");
    await add(A.id, U.assessor.id, "assessor");
    await add(A.id, U.learner.id, "learner");
    await add(A.id, U.target.id, "coordinator");
    await add(A.id, U.removable.id, "assessor");
    await add(B.id, U.otherOwner.id, "owner");
    await add(B.id, U.otherStaff.id, "admin");
    // One open staff invitation and one open learner invitation in A; one staff invitation in B.
    await q(
      `INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at)
       VALUES ($1,$2,'assessor',$3, now() + interval '14 days'),
              ($1,$4,'learner',$3, now() + interval '14 days'),
              ($5,$6,'admin',$7, now() + interval '14 days')`,
      [
        A.id,
        `staff.invite.${run}@t72.example`,
        U.owner.id,
        `learner.invite.${run}@t72.example`,
        B.id,
        `b.invite.${run}@t72.example`,
        U.otherOwner.id,
      ],
    );
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t72-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  type Key = keyof typeof U;
  const sessionFor = (u: Key) =>
    helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  /** The real authorization decision, exactly as the Staff page and the actions use it. */
  async function accessFor(
    u: Key,
    permission: "members:view" | "members:manage" = "members:view",
    slug = A.slug,
  ) {
    const r = await access.evaluateOrgAccess(sessionFor(u), slug, permission);
    if (r.status !== "ok") throw new Error(`no access: ${r.status}`);
    return { user: r.user, org: r.org, role: r.role };
  }
  const decision = (u: Key, permission: "members:view" | "members:manage", slug = A.slug) =>
    access.evaluateOrgAccess(sessionFor(u), slug, permission).then((r) => r.status);
  const membershipId = async (user: string) =>
    (
      await q("SELECT id FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        A.id,
        user,
      ])
    ).rows[0]?.id as string;

  describe("who can open the Staff page", () => {
    it("owner, admin, coordinator and assessor can view; learners are denied", async () => {
      for (const u of ["owner", "admin", "coord", "assessor"] as const) {
        expect(await decision(u, "members:view")).toBe("ok");
      }
      expect(await decision("learner", "members:view")).toBe("forbidden");
    });

    it("only owner and admin may manage (the permission every staff action re-checks)", async () => {
      expect(await decision("owner", "members:manage")).toBe("ok");
      expect(await decision("admin", "members:manage")).toBe("ok");
      expect(await decision("coord", "members:manage")).toBe("forbidden");
      expect(await decision("assessor", "members:manage")).toBe("forbidden");
      expect(await decision("learner", "members:manage")).toBe("forbidden");
    });

    it("another organization's Staff page is not found (same as a made-up slug)", async () => {
      expect(await decision("admin", "members:view", B.slug)).toBe("not-found");
      expect(await decision("admin", "members:view", `t72-${run}-nope`)).toBe("not-found");
    });
  });

  describe("the staff list", () => {
    it("shows staff only - learners are left out - with name, email, role and status", async () => {
      const data = await staff.getStaffPageData(await accessFor("coord"));
      const ids = data.staff.map((m) => m.userId);
      expect(ids).not.toContain(U.learner.id);
      expect(ids.sort()).toEqual(
        [U.owner, U.owner2, U.admin, U.coord, U.assessor, U.target, U.removable]
          .map((u) => u.id)
          .sort(),
      );
      expect(data.staff.find((m) => m.userId === U.admin.id)).toMatchObject({
        name: U.admin.name,
        email: U.admin.email,
        role: "admin",
        status: "active",
        isSelf: false,
      });
      expect(data.staff.every((m) => staff.isStaffRole(m.role))).toBe(true);
    });

    it("never includes another organization's staff or invitations", async () => {
      const data = await staff.getStaffPageData(await accessFor("owner"));
      const ids = data.staff.map((m) => m.userId);
      expect(ids).not.toContain(U.otherOwner.id);
      expect(ids).not.toContain(U.otherStaff.id);
      expect(data.invitations.map((i) => i.email)).not.toContain(`b.invite.${run}@t72.example`);

      // Even a forged access pointing at B (not a member) sees nothing: RLS.
      const forged = {
        ...(await accessFor("owner")),
        org: { id: B.id, slug: B.slug, name: B.name },
      };
      const forgedData = await staff.getStaffPageData(forged);
      expect(forgedData.staff).toEqual([]);
      expect(forgedData.invitations).toEqual([]);
    });

    it("managers see open staff invitations only (no learner invitations)", async () => {
      const data = await staff.getStaffPageData(await accessFor("admin"));
      expect(data.invitations.map((i) => i.email)).toEqual([`staff.invite.${run}@t72.example`]);
    });

    it("coordinator and assessor get a view-only page: no manage flags, no invitations", async () => {
      for (const u of ["coord", "assessor"] as const) {
        const data = await staff.getStaffPageData(await accessFor(u));
        expect(data.canManage).toBe(false);
        expect(data.canManageOwners).toBe(false);
        expect(data.invitations).toEqual([]);
      }
    });

    it("an admin may not grant or invite owner; an owner may", async () => {
      const a = await staff.getStaffPageData(await accessFor("admin"));
      expect(a.canManage).toBe(true);
      expect(a.canManageOwners).toBe(false);
      expect(a.invitableRoles).toEqual(["admin", "coordinator", "assessor"]);
      expect(a.grantableRoles).not.toContain("owner");

      const o = await staff.getStaffPageData(await accessFor("owner"));
      expect(o.canManageOwners).toBe(true);
      expect(o.invitableRoles).toEqual(["owner", "admin", "coordinator", "assessor"]);
      expect(o.invitableRoles).not.toContain("learner");
    });
  });

  describe("staff actions use the unchanged Stage 5 services", () => {
    it("an admin invites a staff member; it appears in the open staff invitations", async () => {
      const email = `new.coord.${run}@t72.example`;
      await members.inviteMember(await accessFor("admin", "members:manage"), {
        email,
        role: "coordinator",
      });
      const data = await staff.getStaffPageData(await accessFor("admin"));
      expect(data.invitations.map((i) => i.email)).toContain(email);
    });

    it("an admin still cannot invite an owner", async () => {
      await expect(
        members.inviteMember(await accessFor("admin", "members:manage"), {
          email: `x.${run}@t72.example`,
          role: "owner",
        }),
      ).rejects.toThrow(/Only an owner can invite another owner/);
    });

    it("an admin changes a staff role; moving someone to learner removes them from the staff list", async () => {
      const mgr = await accessFor("admin", "members:manage");
      const id = await membershipId(U.target.id);
      await members.changeMemberRole(mgr, id, "assessor");
      let data = await staff.getStaffPageData(await accessFor("admin"));
      expect(data.staff.find((m) => m.userId === U.target.id)?.role).toBe("assessor");

      await members.changeMemberRole(mgr, id, "learner");
      data = await staff.getStaffPageData(await accessFor("admin"));
      expect(data.staff.map((m) => m.userId)).not.toContain(U.target.id);
    });

    it("owner protections are unchanged: an admin cannot change or remove an owner", async () => {
      const mgr = await accessFor("admin", "members:manage");
      const ownerId = await membershipId(U.owner2.id);
      await expect(members.changeMemberRole(mgr, ownerId, "admin")).rejects.toThrow();
      await expect(members.removeMember(mgr, ownerId)).rejects.toThrow();
      const row = (await q("SELECT role FROM memberships WHERE id = $1", [ownerId])).rows[0];
      expect(row?.role).toBe("owner");
    });

    it("an admin removes a staff member; they leave the staff list", async () => {
      const mgr = await accessFor("admin", "members:manage");
      await members.removeMember(mgr, await membershipId(U.removable.id));
      const data = await staff.getStaffPageData(await accessFor("admin"));
      expect(data.staff.map((m) => m.userId)).not.toContain(U.removable.id);
    });

    it("an admin cannot change a member of another organization", async () => {
      const mgr = await accessFor("admin", "members:manage");
      const bId = (
        await q("SELECT id FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          B.id,
          U.otherStaff.id,
        ])
      ).rows[0].id as string;
      await expect(members.changeMemberRole(mgr, bId, "learner")).rejects.toThrow();
      const row = (await q("SELECT role FROM memberships WHERE id = $1", [bId])).rows[0];
      expect(row?.role).toBe("admin");
    });
  });
});
