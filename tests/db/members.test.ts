import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, asApp, attempt, hasTestDatabase } from "./test-db";

/**
 * Members and invitations (Step 5.6) against the real test database, as the restricted
 * app role. A fresh, isolated set of synthetic users and organizations is created for
 * this file and removed afterwards.
 */
describe.skipIf(!hasTestDatabase)("members and invitations (app role, real database)", () => {
  let members: typeof import("@/server/orgs/members");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string, verified = true) => ({
    id: randomUUID(),
    sub: `t56-${run}-${label}`,
    email: verified ? `${label}.${run}@t56.example` : null,
    name: `T56 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    learner: mk("learner"),
    target: mk("target"), // role-change target
    removable: mk("removable"),
    otherOwner: mk("otherowner"),
    invitee: mk("invitee"),
    stranger: mk("stranger"),
    unverified: mk("unverified", false),
    late: mk("late"),
    revoked: mk("revoked"),
    padmin: mk("padmin"), // Platform Admin (flag set below)
  };
  const A = { id: randomUUID(), slug: `t56-${run}-a`, name: "T56 Alpha Academy" };
  const B = { id: randomUUID(), slug: `t56-${run}-b`, name: "T56 Beta Training" };
  const S = { id: randomUUID(), slug: `t56-${run}-s`, name: "T56 Suspended" };

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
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
    await q(
      "INSERT INTO organizations (id, slug, name, status, created_by_user_id) VALUES ($1,$2,$3,'suspended',$4)",
      [S.id, S.slug, S.name, U.otherOwner.id],
    );
    const add = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        org,
        user,
        role,
      ]);
    await add(A.id, U.owner.id, "owner");
    await add(A.id, U.admin.id, "admin");
    await add(A.id, U.coord.id, "coordinator");
    await add(A.id, U.assessor.id, "assessor");
    await add(A.id, U.learner.id, "learner");
    await add(A.id, U.target.id, "coordinator");
    await add(A.id, U.removable.id, "learner");
    await add(B.id, U.otherOwner.id, "owner");
    await add(S.id, U.otherOwner.id, "owner");
    await q("UPDATE users SET is_platform_admin = true WHERE id = $1", [U.padmin.id]);
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, S.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t56-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  type Key = keyof typeof U;
  const sessionFor = (u: Key) =>
    helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email ?? "", name: U[u].name, dbUserId: U[u].id },
    });

  /** The real authorization decision, exactly as the actions use it. */
  async function accessFor(
    u: Key,
    slug = A.slug,
    permission: "members:view" | "members:manage" = "members:manage",
  ) {
    const r = await access.evaluateOrgAccess(sessionFor(u), slug, permission);
    if (r.status !== "ok") throw new Error(`no access: ${r.status}`);
    return { user: r.user, org: r.org, role: r.role };
  }
  const decision = (u: Key, slug: string, permission: "members:view" | "members:manage") =>
    access.evaluateOrgAccess(sessionFor(u), slug, permission).then((r) => r.status);
  const membershipId = async (org: string, user: string) =>
    (await q("SELECT id FROM memberships WHERE organization_id = $1 AND user_id = $2", [org, user]))
      .rows[0]?.id as string;
  const audit = async (action: string) =>
    (
      await q(
        "SELECT actor_user_id, details FROM audit_events WHERE organization_id = $1 AND action = $2 ORDER BY created_at",
        [A.id, action],
      )
    ).rows;

  // ------------------------------------------------------------------ viewing members
  describe("viewing members", () => {
    it("staff roles can view members; learners cannot", async () => {
      for (const u of ["owner", "admin", "coord", "assessor"] as const) {
        expect(await decision(u, A.slug, "members:view")).toBe("ok");
      }
      expect(await decision("learner", A.slug, "members:view")).toBe("forbidden");
    });

    it("lists the organization's members with emails, marking yourself", async () => {
      const list = await members.listMembers(await accessFor("coord", A.slug, "members:view"));
      expect(list).toHaveLength(7);
      const me = list.find((m) => m.userId === U.coord.id);
      expect(me).toMatchObject({ isSelf: true, role: "coordinator", email: U.coord.email });
    });

    it("defense in depth: even if a learner reached the list, RLS shows only their own row", async () => {
      const learnerAccess = {
        user: { ...(await accessFor("admin")).user, id: U.learner.id },
        org: { id: A.id, slug: A.slug, name: A.name },
        role: "learner" as const,
      };
      const list = await members.listMembers(learnerAccess);
      expect(list.map((m) => m.userId)).toEqual([U.learner.id]);
    });

    it("never shows another organization's members", async () => {
      expect(await decision("admin", B.slug, "members:view")).toBe("not-found");
      const forged = {
        ...(await accessFor("admin")),
        org: { id: B.id, slug: B.slug, name: B.name },
      };
      expect(await members.listMembers(forged)).toEqual([]);
    });
  });

  // ----------------------------------------------------------------------- inviting
  describe("inviting", () => {
    it("an admin invites for an exact role; it is stored for 14 days and audited", async () => {
      const email = `new.learner.${run}@t56.example`;
      const { id } = await members.inviteMember(await accessFor("admin"), {
        email,
        role: "learner",
      });
      const [row] = (await q("SELECT * FROM invitations WHERE id = $1", [id])).rows;
      expect(row).toMatchObject({
        organization_id: A.id,
        email,
        role: "learner",
        invited_by_user_id: U.admin.id,
        accepted_at: null,
        revoked_at: null,
      });
      const days = (row.expires_at.getTime() - row.created_at.getTime()) / 86_400_000;
      expect(days).toBeCloseTo(14, 1);
      expect((await audit("invitation.created")).at(-1)).toEqual({
        actor_user_id: U.admin.id,
        details: { email, role: "learner" },
      });
    });

    it("an admin cannot invite an owner (app rule and database guard)", async () => {
      await expect(
        members.inviteMember(await accessFor("admin"), {
          email: `x.${run}@t56.example`,
          role: "owner",
        }),
      ).rejects.toThrow(/Only an owner can invite another owner/);
    });

    it("an owner can invite an owner", async () => {
      await expect(
        members.inviteMember(await accessFor("owner"), {
          email: `co.owner.${run}@t56.example`,
          role: "owner",
        }),
      ).resolves.toMatchObject({ id: expect.any(String) });
    });

    it("rejects a second open invitation for the same email (any letter case)", async () => {
      const email = `dup.${run}@t56.example`;
      await members.inviteMember(await accessFor("admin"), { email, role: "assessor" });
      await expect(
        members.inviteMember(await accessFor("admin"), {
          email: email.toUpperCase(),
          role: "learner",
        }),
      ).rejects.toThrow(/already an open invitation/);
    });

    it("rejects inviting someone who is already a member", async () => {
      await expect(
        members.inviteMember(await accessFor("admin"), { email: U.coord.email!, role: "learner" }),
      ).rejects.toThrow(/already a member/);
    });

    it("coordinators may not manage members, and the database refuses if they try anyway", async () => {
      expect(await decision("coord", A.slug, "members:manage")).toBe("forbidden");
      const coordAccess = await accessFor("coord", A.slug, "members:view");
      await expect(
        members.inviteMember(coordAccess, { email: `sneaky.${run}@t56.example`, role: "learner" }),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
    });

    it("cannot invite into another organization with a forged context", async () => {
      const forged = {
        ...(await accessFor("admin")),
        org: { id: B.id, slug: B.slug, name: B.name },
      };
      await expect(
        members.inviteMember(forged, { email: `cross.${run}@t56.example`, role: "learner" }),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      expect(
        (await q("SELECT 1 FROM invitations WHERE email = $1", [`cross.${run}@t56.example`]))
          .rowCount,
      ).toBe(0);
    });

    it("validates email and role on the server", () => {
      expect(
        members.inviteSchema.safeParse({ email: "not-an-email", role: "learner" }).success,
      ).toBe(false);
      expect(
        members.inviteSchema.safeParse({ email: "a@b.example", role: "superadmin" }).success,
      ).toBe(false);
      expect(
        members.inviteSchema.parse({ email: "  Mixed.Case@T56.Example ", role: "learner" }).email,
      ).toBe("mixed.case@t56.example");
    });
  });

  // ------------------------------------------------------------------- role changes
  describe("changing roles", () => {
    it("an admin changes a non-owner's role, audited with from/to", async () => {
      await members.changeMemberRole(
        await accessFor("admin"),
        await membershipId(A.id, U.target.id),
        "assessor",
      );
      expect(
        (await q("SELECT role FROM memberships WHERE user_id = $1", [U.target.id])).rows[0].role,
      ).toBe("assessor");
      expect((await audit("membership.role_changed")).at(-1)).toEqual({
        actor_user_id: U.admin.id,
        details: { userId: U.target.id, from: "coordinator", to: "assessor" },
      });
    });

    it("an admin cannot promote to owner, change an owner, or remove an owner", async () => {
      const adminAccess = await accessFor("admin");
      await expect(
        members.changeMemberRole(adminAccess, await membershipId(A.id, U.target.id), "owner"),
      ).rejects.toThrow(/Only an owner/);
      await expect(
        members.changeMemberRole(adminAccess, await membershipId(A.id, U.owner.id), "admin"),
      ).rejects.toThrow(/Only an owner/);
      await expect(
        members.removeMember(adminAccess, await membershipId(A.id, U.owner.id)),
      ).rejects.toThrow(/Only an owner can remove an owner/);
      expect(
        (await q("SELECT role FROM memberships WHERE user_id = $1", [U.owner.id])).rows[0].role,
      ).toBe("owner");
    });

    it("nobody can change or remove their own membership here", async () => {
      await expect(
        members.changeMemberRole(
          await accessFor("admin"),
          await membershipId(A.id, U.admin.id),
          "owner",
        ),
      ).rejects.toThrow(/your own membership/);
      await expect(
        members.changeMemberRole(
          await accessFor("owner"),
          await membershipId(A.id, U.owner.id),
          "admin",
        ),
      ).rejects.toThrow(/your own membership/);
      await expect(
        members.removeMember(await accessFor("owner"), await membershipId(A.id, U.owner.id)),
      ).rejects.toThrow(/your own membership/);
    });

    it("an owner can make someone an owner and later change them back", async () => {
      const ownerAccess = await accessFor("owner");
      const id = await membershipId(A.id, U.target.id);
      await members.changeMemberRole(ownerAccess, id, "owner");
      await members.changeMemberRole(ownerAccess, id, "coordinator");
      expect((await q("SELECT role FROM memberships WHERE id = $1", [id])).rows[0].role).toBe(
        "coordinator",
      );
    });

    it("cannot touch a membership of another organization", async () => {
      await expect(
        members.changeMemberRole(
          await accessFor("owner"),
          await membershipId(B.id, U.otherOwner.id),
          "learner",
        ),
      ).rejects.toThrow(/not found in this organization/);
      expect(
        (
          await q("SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2", [
            B.id,
            U.otherOwner.id,
          ])
        ).rows[0].role,
      ).toBe("owner");
    });

    it("a Platform Admin cannot manage members; nothing is changed or audited", async () => {
      // Least privilege (migration 0006): Platform Admins can view member lists only.
      const actor = {
        user: { id: U.padmin.id, sub: U.padmin.sub, email: U.padmin.email!, name: U.padmin.name },
        org: { id: B.id, slug: B.slug, name: B.name },
        role: "owner" as const, // even if application code wrongly claimed owner access
      };
      const auditBefore = (
        await q("SELECT count(*)::int n FROM audit_events WHERE organization_id = $1", [B.id])
      ).rows[0].n;
      await expect(
        members.changeMemberRole(actor, await membershipId(B.id, U.otherOwner.id), "admin"),
      ).rejects.toThrow("You do not have permission to make that change.");
      await expect(
        members.removeMember(actor, await membershipId(B.id, U.otherOwner.id)),
      ).rejects.toThrow("You do not have permission to make that change.");
      expect(
        (await q("SELECT role FROM memberships WHERE organization_id = $1", [B.id])).rows[0].role,
      ).toBe("owner");
      expect(
        (await q("SELECT count(*)::int n FROM audit_events WHERE organization_id = $1", [B.id]))
          .rows[0].n,
      ).toBe(auditBefore);
    });

    it("the database keeps at least one active owner, even for the owner themselves", async () => {
      // otherOwner is the ONLY owner of B. The app already refuses self-changes, so this goes
      // straight to the database as the app role - only the last-owner rule can stop it.
      // (The app's friendly message for this error is covered in tests/orgs/member-errors.test.ts.)
      await asApp({ userId: U.otherOwner.id, orgId: B.id }, async (db) => {
        const demote = await attempt(
          db,
          "UPDATE memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2",
          [B.id, U.otherOwner.id],
        );
        expect(demote).toMatchObject({ code: "23514" });
        const leave = await attempt(
          db,
          "DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2",
          [B.id, U.otherOwner.id],
        );
        expect(leave).toMatchObject({ code: "23514" });
      });
      expect(
        (await q("SELECT role FROM memberships WHERE organization_id = $1", [B.id])).rows[0].role,
      ).toBe("owner");
    });
  });

  // ------------------------------------------- Stage 13: integration acting-member guard
  describe("integration acting member", () => {
    it("cannot be demoted or removed until reassigned, with its own message (not the last-owner one)", async () => {
      const integrationId = randomUUID();
      await q(
        `INSERT INTO integrations (id, organization_id, public_id, name, acting_user_id, scopes,
                                   allowed_event_types, created_by_user_id)
         VALUES ($1, $2, $3, 'T56 HR', $4, '{members.read}', '{ping}', $4)`,
        [integrationId, A.id, `int_${randomUUID().replace(/-/g, "").slice(0, 22)}`, U.admin.id],
      );
      try {
        const ownerAccess = await accessFor("owner");
        const adminMembership = await membershipId(A.id, U.admin.id);
        const message =
          "This member acts for an integration. Reassign the integration to another owner or admin first.";
        await expect(
          members.changeMemberRole(ownerAccess, adminMembership, "coordinator"),
        ).rejects.toThrow(message);
        await expect(members.removeMember(ownerAccess, adminMembership)).rejects.toThrow(message);
        // Owner <-> admin keeps integrations:manage, so it stays allowed.
        await members.changeMemberRole(ownerAccess, adminMembership, "owner");
        await members.changeMemberRole(ownerAccess, adminMembership, "admin");
        expect(
          (await q("SELECT role, status FROM memberships WHERE id = $1", [adminMembership]))
            .rows[0],
        ).toEqual({ role: "admin", status: "active" });
      } finally {
        await q("DELETE FROM integrations WHERE id = $1", [integrationId]);
      }
    });
  });

  // ------------------------------------------------------------------------ removing
  describe("removing members", () => {
    it("an admin removes a learner; they lose access immediately; audited", async () => {
      expect(await decision("removable", A.slug, "members:view")).toBe("forbidden"); // still a learner
      await members.removeMember(
        await accessFor("admin"),
        await membershipId(A.id, U.removable.id),
      );
      expect(await membershipId(A.id, U.removable.id)).toBeUndefined();
      expect(await decision("removable", A.slug, "members:view")).toBe("not-found");
      expect((await audit("membership.removed")).at(-1)).toEqual({
        actor_user_id: U.admin.id,
        details: { userId: U.removable.id, role: "learner" },
      });
    });
  });

  // ------------------------------------------------------------ invitations: accepting
  describe("accepting invitations", () => {
    it("the invited user (verified, matching email) sees the organization and joins with exactly that role", async () => {
      await members.inviteMember(await accessFor("admin"), {
        email: U.invitee.email!,
        role: "assessor",
      });
      const mine = await members.listMyInvitations(U.invitee.id);
      expect(mine).toEqual([
        expect.objectContaining({
          role: "assessor",
          org: { id: A.id, slug: A.slug, name: A.name },
        }),
      ]);

      await expect(members.acceptInvitation(U.invitee.id, mine[0].id)).resolves.toEqual({
        orgSlug: A.slug,
      });
      expect(
        (
          await q("SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2", [
            A.id,
            U.invitee.id,
          ])
        ).rows[0].role,
      ).toBe("assessor");
      const [inv] = (
        await q("SELECT accepted_at, accepted_by_user_id FROM invitations WHERE id = $1", [
          mine[0].id,
        ])
      ).rows;
      expect(inv.accepted_by_user_id).toBe(U.invitee.id);
      expect(inv.accepted_at).toBeInstanceOf(Date);
      expect((await audit("invitation.accepted")).at(-1)).toEqual({
        actor_user_id: U.invitee.id,
        details: { role: "assessor" },
      });
      expect(await decision("invitee", A.slug, "members:view")).toBe("ok");
    });

    it("an accepted invitation cannot be used again", async () => {
      const [{ id }] = (await q("SELECT id FROM invitations WHERE email = $1", [U.invitee.email]))
        .rows;
      await expect(members.acceptInvitation(U.invitee.id, id)).rejects.toThrow(
        /no longer available/,
      );
    });

    it("someone else (different email) cannot accept it", async () => {
      const email = `for.someone.${run}@t56.example`;
      const { id } = await members.inviteMember(await accessFor("admin"), {
        email,
        role: "learner",
      });
      expect(await members.listMyInvitations(U.stranger.id)).toEqual([]);
      await expect(members.acceptInvitation(U.stranger.id, id)).rejects.toThrow(
        /no longer available/,
      );
      expect(await membershipId(A.id, U.stranger.id)).toBeUndefined();
    });

    it("an unverified email can never accept, even if it matches", async () => {
      // The invitation is for the address this user typed at sign-up, but Cognito has not
      // verified it, so users.email is NULL and nothing matches.
      const email = `unverified.${run}@t56.example`;
      const { id } = await members.inviteMember(await accessFor("admin"), {
        email,
        role: "learner",
      });
      expect(await members.listMyInvitations(U.unverified.id)).toEqual([]);
      await expect(members.acceptInvitation(U.unverified.id, id)).rejects.toThrow(
        /no longer available/,
      );
    });

    it("an expired invitation cannot be accepted", async () => {
      const id = randomUUID();
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q(
        "INSERT INTO invitations (id, organization_id, email, role, created_at, expires_at) VALUES ($1,$2,$3,'learner', now() - interval '20 days', now() - interval '6 days')",
        [id, A.id, U.late.email],
      );
      await q("COMMIT");
      expect(await members.listMyInvitations(U.late.id)).toEqual([]);
      await expect(members.acceptInvitation(U.late.id, id)).rejects.toThrow(/no longer available/);
    });

    it("a revoked invitation cannot be accepted (revoke is audited)", async () => {
      const { id } = await members.inviteMember(await accessFor("admin"), {
        email: U.revoked.email!,
        role: "learner",
      });
      expect(await members.listMyInvitations(U.revoked.id)).toHaveLength(1);
      await members.revokeInvitation(await accessFor("admin"), id);
      expect(await members.listMyInvitations(U.revoked.id)).toEqual([]);
      await expect(members.acceptInvitation(U.revoked.id, id)).rejects.toThrow(
        /no longer available/,
      );
      expect((await audit("invitation.revoked")).at(-1)).toEqual({
        actor_user_id: U.admin.id,
        details: { email: U.revoked.email, role: "learner" },
      });
    });

    it("an admin cannot revoke an owner invitation", async () => {
      const { id } = await members.inviteMember(await accessFor("owner"), {
        email: `owner.inv.${run}@t56.example`,
        role: "owner",
      });
      await expect(members.revokeInvitation(await accessFor("admin"), id)).rejects.toThrow(
        /Only an owner can revoke/,
      );
    });

    it("invitations to a suspended organization are not offered", async () => {
      await q(
        "INSERT INTO invitations (organization_id, email, role, expires_at) VALUES ($1,$2,'learner', now() + interval '1 day')",
        [S.id, U.stranger.email],
      );
      expect(await members.listMyInvitations(U.stranger.id)).toEqual([]);
    });

    it("the invitee sees only name/URL of the inviting organization - not its members", async () => {
      await members.inviteMember(await accessFor("otherOwner", B.slug), {
        email: U.stranger.email!,
        role: "learner",
      });
      const [inv] = await members.listMyInvitations(U.stranger.id);
      expect(inv.org).toEqual({ id: B.id, slug: B.slug, name: B.name });
      expect(await decision("stranger", B.slug, "members:view")).toBe("not-found"); // not a member yet
    });
  });
});
