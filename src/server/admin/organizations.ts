import "server-only";
import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { PlatformAdmin } from "@/server/authz/platform-admin";
import { withDbContext } from "@/server/db/context";
import {
  auditEvents,
  invitations,
  memberships,
  organizations,
  users,
  type MemberRole,
} from "@/server/db/schema";
import { INVITATION_LIFETIME_DAYS, inviteSchema } from "@/server/orgs/members";
import { SlugTakenError, organizationInputSchema } from "@/server/orgs/organizations";

/**
 * Platform Admin organization management (Step 5.7).
 *
 * Every function takes the `PlatformAdmin` returned by requirePlatformAdmin /
 * checkPlatformAdmin. Queries run as the restricted app role with the admin's own user id;
 * PostgreSQL's RLS grants the cross-organization access only because that user's
 * is_platform_admin flag is true in the database.
 *
 * Deliberately NOT here: joining organizations, or reading tenant training data. Admins
 * see organizations and member lists only, and viewing a member list is audited.
 */

export class AdminActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminActionError";
  }
}

function pgError(error: unknown): { code?: string; constraint?: string } {
  return ((error as { cause?: unknown })?.cause ?? error) as { code?: string; constraint?: string };
}

const idSchema = z.uuid({ message: "Invalid organization." });

export const providerOrgSchema = organizationInputSchema.extend({
  ownerEmail: inviteSchema.shape.email,
});

export interface AdminOrgRow {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  memberCount: number;
  createdAt: Date;
}

/** All organizations with their member counts. */
export async function listAllOrganizations(admin: PlatformAdmin): Promise<AdminOrgRow[]> {
  return withDbContext({ userId: admin.user.id }, (tx) =>
    tx
      .select({
        id: organizations.id,
        slug: organizations.slug,
        name: organizations.name,
        status: organizations.status,
        createdAt: organizations.createdAt,
        // Platform Admins cannot read memberships across organizations (least privilege,
        // migration 0006); this database function returns only the number.
        memberCount: sql<number>`coalesce(app.admin_member_count(${organizations.id}), 0)`,
      })
      .from(organizations)
      .orderBy(asc(organizations.name)),
  );
}

/**
 * Create an organization for a training provider. The admin does NOT become a member:
 * the provider receives an OWNER invitation for their email and accepts it after signing
 * in with that verified address. Organization, invitation and audit events: one transaction.
 */
export async function createOrganizationForProvider(
  admin: PlatformAdmin,
  input: z.infer<typeof providerOrgSchema>,
): Promise<{ id: string; slug: string }> {
  const id = randomUUID();
  try {
    await withDbContext({ userId: admin.user.id, organizationId: id }, async (tx) => {
      await tx.insert(organizations).values({
        id,
        name: input.name,
        slug: input.slug,
        createdByUserId: admin.user.id,
      });
      const [invitation] = await tx
        .insert(invitations)
        .values({
          organizationId: id,
          email: input.ownerEmail,
          role: "owner",
          invitedByUserId: admin.user.id,
          expiresAt: sql`now() + make_interval(days => ${INVITATION_LIFETIME_DAYS})`,
        })
        .returning({ id: invitations.id });
      await tx.insert(auditEvents).values([
        {
          organizationId: id,
          actorUserId: admin.user.id,
          action: "organization.created",
          targetType: "organization",
          targetId: id,
          details: { name: input.name, slug: input.slug, by: "platform_admin" },
        },
        {
          organizationId: id,
          actorUserId: admin.user.id,
          action: "invitation.created",
          targetType: "invitation",
          targetId: invitation.id,
          details: { email: input.ownerEmail, role: "owner", by: "platform_admin" },
        },
      ]);
    });
  } catch (error) {
    const pg = pgError(error);
    if (pg.code === "23505" && pg.constraint === "organizations_slug_key")
      throw new SlugTakenError();
    throw error;
  }
  return { id, slug: input.slug };
}

/** Suspend or reactivate. Data is kept; members are blocked while suspended (Step 5.4). */
export async function setOrganizationStatus(
  admin: PlatformAdmin,
  organizationId: string,
  status: "active" | "suspended",
): Promise<void> {
  const id = idSchema.parse(organizationId);
  await withDbContext({ userId: admin.user.id, organizationId: id }, async (tx) => {
    const [org] = await tx
      .select({ status: organizations.status })
      .from(organizations)
      .where(eq(organizations.id, id));
    if (!org) throw new AdminActionError("Organization not found.");
    if (org.status === status) {
      throw new AdminActionError(status === "suspended" ? "Already suspended." : "Already active.");
    }

    await tx.update(organizations).set({ status }).where(eq(organizations.id, id));
    await tx.insert(auditEvents).values({
      organizationId: id,
      actorUserId: admin.user.id,
      action: status === "suspended" ? "organization.suspended" : "organization.reactivated",
      targetType: "organization",
      targetId: id,
      details: { from: org.status, to: status, by: "platform_admin" },
    });
  });
}

export interface AdminOrgDetail {
  org: { id: string; slug: string; name: string; status: "active" | "suspended" };
  members: {
    userId: string;
    name: string;
    email: string | null;
    role: MemberRole;
    status: string;
  }[];
}

/**
 * One organization and its member list (read-only). The view itself is recorded in the
 * organization's audit log, so Platform Admins never look at member data silently.
 */
export async function viewOrganizationMembers(
  admin: PlatformAdmin,
  organizationId: string,
): Promise<AdminOrgDetail | null> {
  const id = idSchema.safeParse(organizationId);
  if (!id.success) return null;

  return withDbContext({ userId: admin.user.id, organizationId: id.data }, async (tx) => {
    const [org] = await tx
      .select({
        id: organizations.id,
        slug: organizations.slug,
        name: organizations.name,
        status: organizations.status,
      })
      .from(organizations)
      .where(eq(organizations.id, id.data));
    if (!org) return null;

    const memberRows = await tx
      .select({
        userId: memberships.userId,
        name: users.name,
        email: users.email,
        role: memberships.role,
        status: memberships.status,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.organizationId, id.data))
      .orderBy(asc(memberships.role), asc(users.name));
    // (No invitation count: Platform Admins cannot read a tenant's invitations - 0006.)

    await tx.insert(auditEvents).values({
      organizationId: id.data,
      actorUserId: admin.user.id,
      action: "admin.members_viewed",
      targetType: "organization",
      targetId: id.data,
      details: { memberCount: memberRows.length },
    });

    return { org, members: memberRows };
  });
}
