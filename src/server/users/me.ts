import "server-only";
import { eq } from "drizzle-orm";
import { permissionsOf, type MemberRole, type Permission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import { users } from "@/server/db/schema";
import { UnauthenticatedError } from "@/server/errors";
import { listMyOrganizations } from "@/server/orgs/organizations";

/**
 * "Who am I?" for the signed-in user (GET /api/v1/me, Step 6.2).
 *
 * Every field is chosen explicitly - never the session, Cognito tokens or the Cognito `sub`.
 * User details are read fresh from the database (RLS: a user can read only their own row),
 * so a name change or a Platform Admin change shows up immediately.
 */
export interface MeUser {
  id: string;
  /** Verified email, or null when Cognito has not verified one. */
  email: string | null;
  name: string;
  /** Information for the UI only (e.g. an "Admin" link). It grants nothing by itself. */
  isPlatformAdmin: boolean;
}

export interface MeOrganization {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  role: MemberRole;
  /** What the role may do here. Empty while the organization is suspended. */
  permissions: readonly Permission[];
}

export interface Me {
  user: MeUser;
  /** Organizations the user is an ACTIVE member of. */
  organizations: MeOrganization[];
  /** The organization chosen with ?org=<slug> (already access-checked), or null. */
  activeOrganization: MeOrganization | null;
}

/** The selected organization, as already checked by the Stage 5 rules (active membership). */
export interface CheckedOrg {
  id: string;
  slug: string;
  name: string;
  role: MemberRole;
}

export async function getMe(userId: string, activeOrg: CheckedOrg | null): Promise<Me> {
  const [row] = await withDbContext({ userId }, (tx) =>
    tx
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        isPlatformAdmin: users.isPlatformAdmin,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
  );
  // The session points at a user row that no longer exists (or is not visible): sign in again.
  if (!row) throw new UnauthenticatedError("Please sign in again.");

  const organizations = (await listMyOrganizations(userId)).map((o): MeOrganization => ({
    id: o.id,
    slug: o.slug,
    name: o.name,
    status: o.status,
    role: o.role,
    permissions: o.status === "active" ? permissionsOf(o.role) : [],
  }));

  return {
    user: {
      id: row.id,
      email: row.email ?? null,
      name: row.name,
      isPlatformAdmin: row.isPlatformAdmin === true,
    },
    organizations,
    activeOrganization: activeOrg
      ? {
          id: activeOrg.id,
          slug: activeOrg.slug,
          name: activeOrg.name,
          status: "active",
          role: activeOrg.role,
          permissions: permissionsOf(activeOrg.role),
        }
      : null,
  };
}
