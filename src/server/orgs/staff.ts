import "server-only";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { MEMBER_ROLES, type MemberRole } from "@/server/db/schema";
import { listMembers, listOpenInvitations, type InvitationRow, type MemberRow } from "./members";

/**
 * Staff management (Stage 7.2): the Stage 5 member data, limited to staff roles. Every change
 * still goes through the Stage 5 Server Actions and services (invite, change role, remove,
 * revoke), so all rules - owner protections, no self-changes, RLS - stay in one place.
 */
export const STAFF_ROLES = ["owner", "admin", "coordinator", "assessor"] as const;

export const isStaffRole = (role: string): boolean =>
  (STAFF_ROLES as readonly string[]).includes(role);

export interface StaffPageData {
  staff: MemberRow[];
  invitations: InvitationRow[];
  canManage: boolean;
  canManageOwners: boolean;
  /** Roles a staff member may be changed to (all roles: moving someone to learner is allowed). */
  grantableRoles: MemberRole[];
  /** Roles that may be invited from the Staff page (staff roles only). */
  invitableRoles: MemberRole[];
}

/** For a caller who already passed requireOrgPermission(slug, "members:view"). */
export async function getStaffPageData(access: OrgAccess): Promise<StaffPageData> {
  const canManage = hasPermission(access.role, "members:manage");
  const canManageOwners = hasPermission(access.role, "members:manage-owners");
  const grantableRoles = MEMBER_ROLES.filter((r) => canManageOwners || r !== "owner");
  const [members, invitations] = await Promise.all([
    listMembers(access),
    canManage ? listOpenInvitations(access) : Promise.resolve([]),
  ]);
  return {
    staff: members.filter((m) => isStaffRole(m.role)),
    invitations: invitations.filter((i) => isStaffRole(i.role)),
    canManage,
    canManageOwners,
    grantableRoles,
    invitableRoles: grantableRoles.filter(isStaffRole),
  };
}
