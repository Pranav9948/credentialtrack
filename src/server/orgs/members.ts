import "server-only";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import { AppError, databaseError, databaseErrorCode, type ErrorCode } from "@/server/errors";
import {
  MEMBER_ROLES,
  auditEvents,
  invitations,
  memberships,
  organizations,
  users,
  type MemberRole,
} from "@/server/db/schema";

/**
 * Members and invitations (Step 5.6).
 *
 * Every function takes the `OrgAccess` returned by requireOrgPermission/checkOrgPermission,
 * so the caller has ALREADY been authorized for the organization. These functions add the
 * finer rules (owner protection, no self-changes), filter explicitly by organization_id,
 * and run inside withDbContext - so PostgreSQL RLS and guard triggers check everything again.
 */

export const INVITATION_LIFETIME_DAYS = 14;

/** A refusal that is safe to show to the user. */
export class MemberActionError extends AppError {
  constructor(message: string, code: ErrorCode = "RULE_VIOLATION") {
    super(code, message);
    this.name = "MemberActionError";
  }
}

/** The checked caller: only the verified user and organization ids are needed (OrgAccess fits). */
type CheckedCaller = { user: { id: string }; org: { id: string } };

const ctx = (access: CheckedCaller) => ({ userId: access.user.id, organizationId: access.org.id });
const canManageOwners = (access: OrgAccess) => hasPermission(access.role, "members:manage-owners");

/**
 * Row-level security refuses UPDATE/DELETE by silently matching zero rows. Treat that as a
 * refusal (and do not write an audit event for a change that did not happen).
 */
function assertChanged(rows: unknown[]): void {
  if (rows.length !== 1) {
    throw new MemberActionError("You do not have permission to make that change.");
  }
}

// ------------------------------------------------------------------------- validation

export const roleSchema = z.enum(MEMBER_ROLES, { message: "Please choose a valid role." });

export const inviteSchema = z.object({
  email: z
    .string({ message: "Please enter an email address." })
    .trim()
    .toLowerCase()
    .max(320, { message: "Email address is too long." })
    .refine((v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), {
      message: "Please enter a valid email address.",
    }),
  role: roleSchema,
});

const idSchema = z.uuid({ message: "Invalid request." });

// ------------------------------------------------------------------------------ reads

export interface MemberRow {
  membershipId: string;
  userId: string;
  name: string;
  email: string | null;
  role: MemberRole;
  status: "active" | "disabled";
  isSelf: boolean;
}

/** Members of the current organization (requires members:view). */
export async function listMembers(access: CheckedCaller): Promise<MemberRow[]> {
  const rows = await withDbContext(ctx(access), (tx) =>
    tx
      .select({
        membershipId: memberships.id,
        userId: memberships.userId,
        name: users.name,
        email: users.email,
        role: memberships.role,
        status: memberships.status,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.organizationId, access.org.id))
      .orderBy(asc(memberships.role), asc(users.name)),
  );
  return rows.map((r) => ({ ...r, isSelf: r.userId === access.user.id }));
}

/** API view of a member (GET /api/v1/orgs/{slug}/members): exactly these fields. */
export interface ApiMember {
  userId: string;
  name: string;
  email: string | null;
  role: MemberRole;
  status: "active" | "disabled";
}

export const memberListQuerySchema = z
  .object({
    role: z
      .enum(MEMBER_ROLES, {
        message: "Role must be owner, admin, coordinator, assessor or learner.",
      })
      .optional(),
  })
  .strict();

/**
 * Members for the API, optionally only one role (e.g. learners, to find the userId to enrol).
 * Reuses listMembers (same RLS context and organization filter); returns only the public fields.
 */
export async function listMembersForApi(
  caller: CheckedCaller,
  role?: MemberRole,
): Promise<ApiMember[]> {
  const rows = await listMembers(caller);
  return rows
    .filter((r) => role === undefined || r.role === role)
    .map(({ userId, name, email, role: memberRole, status }) => ({
      userId,
      name,
      email,
      role: memberRole,
      status,
    }));
}

export interface InvitationRow {
  id: string;
  email: string;
  role: MemberRole;
  expiresAt: Date;
  expired: boolean;
}

/** Open (not accepted, not revoked) invitations of the current organization (members:manage). */
export async function listOpenInvitations(access: OrgAccess): Promise<InvitationRow[]> {
  const rows = await withDbContext(ctx(access), (tx) =>
    tx
      .select({
        id: invitations.id,
        email: invitations.email,
        role: invitations.role,
        expiresAt: invitations.expiresAt,
      })
      .from(invitations)
      .where(
        and(
          eq(invitations.organizationId, access.org.id),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
        ),
      )
      .orderBy(asc(invitations.email)),
  );
  const now = Date.now();
  return rows.map((r) => ({ ...r, expired: r.expiresAt.getTime() <= now }));
}

// ---------------------------------------------------------------------------- invite

/** Invite someone by email for an exact role. Only owners may invite owners. */
export async function inviteMember(
  access: OrgAccess,
  input: { email: string; role: MemberRole },
): Promise<{ id: string }> {
  if (input.role === "owner" && !canManageOwners(access)) {
    throw new MemberActionError("Only an owner can invite another owner.");
  }

  try {
    return await withDbContext(ctx(access), async (tx) => {
      const existing = await tx
        .select({ id: memberships.id })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(and(eq(memberships.organizationId, access.org.id), eq(users.email, input.email)))
        .limit(1);
      if (existing.length > 0) {
        throw new MemberActionError("That person is already a member of this organization.");
      }

      const [created] = await tx
        .insert(invitations)
        .values({
          organizationId: access.org.id,
          email: input.email,
          role: input.role,
          invitedByUserId: access.user.id,
          expiresAt: sql`now() + make_interval(days => ${INVITATION_LIFETIME_DAYS})`,
        })
        .returning({ id: invitations.id });

      await tx.insert(auditEvents).values({
        organizationId: access.org.id,
        actorUserId: access.user.id,
        action: "invitation.created",
        targetType: "invitation",
        targetId: created.id,
        details: { email: input.email, role: input.role },
      });
      return created;
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (databaseErrorCode(error) === "23505") {
      throw new MemberActionError(
        "There is already an open invitation for that email address.",
        "CONFLICT",
      );
    }
    throw error;
  }
}

/** Revoke an open invitation of the current organization. */
export async function revokeInvitation(access: OrgAccess, invitationId: string): Promise<void> {
  const id = idSchema.parse(invitationId);
  await withDbContext(ctx(access), async (tx) => {
    const [invitation] = await tx
      .select({ role: invitations.role, email: invitations.email })
      .from(invitations)
      .where(
        and(
          eq(invitations.id, id),
          eq(invitations.organizationId, access.org.id),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
        ),
      );
    if (!invitation) throw new MemberActionError("That invitation is no longer open.");
    if (invitation.role === "owner" && !canManageOwners(access)) {
      throw new MemberActionError("Only an owner can revoke an owner invitation.");
    }

    const revoked = await tx
      .update(invitations)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(invitations.id, id), eq(invitations.organizationId, access.org.id)))
      .returning({ id: invitations.id });
    assertChanged(revoked);
    await tx.insert(auditEvents).values({
      organizationId: access.org.id,
      actorUserId: access.user.id,
      action: "invitation.revoked",
      targetType: "invitation",
      targetId: id,
      details: { email: invitation.email, role: invitation.role },
    });
  });
}

// --------------------------------------------------------------- change role / remove

async function loadTarget(
  tx: Parameters<Parameters<typeof withDbContext>[1]>[0],
  access: OrgAccess,
  membershipId: string,
) {
  const [target] = await tx
    .select({ userId: memberships.userId, role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.id, membershipId), eq(memberships.organizationId, access.org.id)));
  if (!target) throw new MemberActionError("That member was not found in this organization.");
  if (target.userId === access.user.id) {
    throw new MemberActionError("You cannot change or remove your own membership here.");
  }
  return target;
}

/** Raised by app.memberships_integration_guard() (drizzle/0048_integrations.sql). */
const ACTING_MEMBER_GUARD = "This member acts for an integration: reassign the integration first";

/**
 * Membership-specific messages for database refusals. A check violation is either the
 * integration acting-member rule (Stage 13, recognized by its exact message) or the last-owner
 * rule (guard trigger); other errors go to the shared translator.
 */
function mapGuardError(error: unknown): never {
  if (error instanceof AppError) throw error;
  const db = databaseError(error);
  const code = db?.code;
  if (code === "23514") {
    if (db?.rawMessage === ACTING_MEMBER_GUARD) {
      throw new MemberActionError(
        "This member acts for an integration. Reassign the integration to another owner or admin first.",
      );
    }
    throw new MemberActionError("An organization must keep at least one active owner.");
  }
  if (code === "42501") {
    throw new MemberActionError("You do not have permission to make that change.", "FORBIDDEN");
  }
  throw error;
}

/** Change another member's role. Owner role changes (to or from) need an owner. */
export async function changeMemberRole(
  access: OrgAccess,
  membershipId: string,
  newRole: MemberRole,
): Promise<void> {
  const id = idSchema.parse(membershipId);
  const role = roleSchema.parse(newRole);
  try {
    await withDbContext(ctx(access), async (tx) => {
      const target = await loadTarget(tx, access, id);
      if ((target.role === "owner" || role === "owner") && !canManageOwners(access)) {
        throw new MemberActionError("Only an owner can grant, change or remove the owner role.");
      }
      if (target.role === role) return;

      const changed = await tx
        .update(memberships)
        .set({ role })
        .where(and(eq(memberships.id, id), eq(memberships.organizationId, access.org.id)))
        .returning({ id: memberships.id });
      assertChanged(changed);
      await tx.insert(auditEvents).values({
        organizationId: access.org.id,
        actorUserId: access.user.id,
        action: "membership.role_changed",
        targetType: "membership",
        targetId: id,
        details: { userId: target.userId, from: target.role, to: role },
      });
    });
  } catch (error) {
    mapGuardError(error);
  }
}

/** Remove another member. Removing an owner needs an owner. */
export async function removeMember(access: OrgAccess, membershipId: string): Promise<void> {
  const id = idSchema.parse(membershipId);
  try {
    await withDbContext(ctx(access), async (tx) => {
      const target = await loadTarget(tx, access, id);
      if (target.role === "owner" && !canManageOwners(access)) {
        throw new MemberActionError("Only an owner can remove an owner.");
      }

      const removed = await tx
        .delete(memberships)
        .where(and(eq(memberships.id, id), eq(memberships.organizationId, access.org.id)))
        .returning({ id: memberships.id });
      assertChanged(removed);
      await tx.insert(auditEvents).values({
        organizationId: access.org.id,
        actorUserId: access.user.id,
        action: "membership.removed",
        targetType: "membership",
        targetId: id,
        details: { userId: target.userId, role: target.role },
      });
    });
  } catch (error) {
    mapGuardError(error);
  }
}

// --------------------------------------------------------- invitee side (any signed-in user)

export interface MyInvitation {
  id: string;
  role: MemberRole;
  expiresAt: Date;
  org: { id: string; slug: string; name: string };
}

/**
 * Open invitations for the signed-in user's VERIFIED email. RLS returns only open,
 * unexpired invitations whose email equals users.email (NULL when unverified -> nothing).
 */
export async function listMyInvitations(userId: string): Promise<MyInvitation[]> {
  const rows = await withDbContext({ userId }, (tx) =>
    tx
      .select({
        id: invitations.id,
        role: invitations.role,
        expiresAt: invitations.expiresAt,
        orgId: organizations.id,
        orgSlug: organizations.slug,
        orgName: organizations.name,
      })
      .from(invitations)
      .innerJoin(organizations, eq(organizations.id, invitations.organizationId))
      .innerJoin(users, eq(users.id, sql`${userId}::uuid`))
      .where(
        and(
          eq(invitations.email, users.email),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
          gt(invitations.expiresAt, sql`now()`),
          eq(organizations.status, "active"),
        ),
      )
      .orderBy(asc(organizations.name)),
  );
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    expiresAt: r.expiresAt,
    org: { id: r.orgId, slug: r.orgSlug, name: r.orgName },
  }));
}

/**
 * Accept an invitation as the signed-in user, for exactly the invited role.
 * Refused unless it is open, unexpired and for this user's verified email - by this code
 * AND by RLS (memberships_insert requires has_open_invitation(org, role)). Joining closes
 * the invitation automatically (database trigger), so it cannot be reused.
 */
export async function acceptInvitation(
  userId: string,
  invitationId: string,
): Promise<{ orgSlug: string }> {
  const id = idSchema.parse(invitationId);
  const unavailable = new MemberActionError("This invitation is no longer available.");

  const [invitation] = (await listMyInvitations(userId)).filter((i) => i.id === id);
  if (!invitation) throw unavailable;

  try {
    await withDbContext({ userId, organizationId: invitation.org.id }, async (tx) => {
      await tx
        .insert(memberships)
        .values({ organizationId: invitation.org.id, userId, role: invitation.role });
      await tx.insert(auditEvents).values({
        organizationId: invitation.org.id,
        actorUserId: userId,
        action: "invitation.accepted",
        targetType: "invitation",
        targetId: id,
        details: { role: invitation.role },
      });
    });
  } catch (error) {
    if (databaseErrorCode(error) === "23505") {
      throw new MemberActionError("You are already a member of this organization.", "CONFLICT");
    }
    if (databaseErrorCode(error) === "42501") throw unavailable; // e.g. expired or revoked meanwhile
    throw error;
  }
  return { orgSlug: invitation.org.slug };
}
