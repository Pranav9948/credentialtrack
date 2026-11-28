import "server-only";
import { and, eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { getSession } from "@/server/auth/current-user";
import { nowSeconds } from "@/server/auth/crypto";
import type { Session } from "@/server/auth/session";
import { withDbContext } from "@/server/db/context";
import { memberships, organizations } from "@/server/db/schema";
import { normalizeSlug } from "@/server/orgs/slug";
import { hasPermission, isMemberRole, type MemberRole, type Permission } from "./permissions";

/** What an authorized request may use. Only returned after every check has passed. */
export interface OrgAccess {
  user: { id: string; sub: string; email: string; name: string };
  org: { id: string; slug: string; name: string };
  role: MemberRole;
}

export type OrgAccessResult =
  | ({ status: "ok" } & OrgAccess)
  | { status: "unauthenticated" } // no / expired session
  | { status: "stale-session" } // signed in before user sync existed (no dbUserId)
  | { status: "not-found" } // no such org OR not an active member (indistinguishable)
  | { status: "suspended" } // member, but the organization is suspended
  | { status: "forbidden" }; // member, but the role lacks the permission

/** The caller's own active membership in the organization with this slug, or null. */
export interface MembershipLookup {
  org: { id: string; slug: string; name: string; status: "active" | "suspended" };
  role: string;
}

/**
 * Database lookup, as the restricted app role with only the user's own id as context.
 * RLS shows a user only organizations they are an ACTIVE member of, and the query also
 * filters explicitly by user and slug. A non-member (even a Platform Admin) gets null.
 */
export async function findMembership(
  userId: string,
  slug: string,
): Promise<MembershipLookup | null> {
  const rows = await withDbContext({ userId }, (tx) =>
    tx
      .select({
        id: organizations.id,
        slug: organizations.slug,
        name: organizations.name,
        status: organizations.status,
        role: memberships.role,
      })
      .from(organizations)
      .innerJoin(
        memberships,
        and(eq(memberships.organizationId, organizations.id), eq(memberships.userId, userId)),
      )
      .where(and(eq(organizations.slug, slug), eq(memberships.status, "active")))
      .limit(1),
  );
  const row = rows[0];
  if (!row) return null;
  return {
    org: { id: row.id, slug: row.slug, name: row.name, status: row.status },
    role: row.role,
  };
}

/**
 * The authorization decision (pure: no cookies, no redirects - easy to test).
 * Order matters: identity -> organization + membership -> suspension -> permission.
 */
export async function evaluateOrgAccess(
  session: Session | null,
  rawSlug: string,
  permission: Permission,
  lookup: (userId: string, slug: string) => Promise<MembershipLookup | null> = findMembership,
): Promise<OrgAccessResult> {
  if (!session || session.accessTokenExpiresAt <= nowSeconds())
    return { status: "unauthenticated" };

  const userId = session.user.dbUserId;
  if (!userId) return { status: "stale-session" };

  const slug = normalizeSlug(rawSlug);
  if (!slug) return { status: "not-found" };

  const found = await lookup(userId, slug);
  if (!found || !isMemberRole(found.role)) return { status: "not-found" };
  if (found.org.status !== "active") return { status: "suspended" };
  if (!hasPermission(found.role, permission)) return { status: "forbidden" };

  return {
    status: "ok",
    user: { id: userId, sub: session.user.sub, email: session.user.email, name: session.user.name },
    org: { id: found.org.id, slug: found.org.slug, name: found.org.name },
    role: found.role,
  };
}

/** Non-throwing check for Server Actions (return a friendly error instead of redirecting). */
export async function checkOrgPermission(
  slug: string,
  permission: Permission,
): Promise<OrgAccessResult> {
  return evaluateOrgAccess(await getSession(), slug, permission);
}

/**
 * Use at the top of every organization page (and in actions that prefer redirects).
 *
 *   const { user, org, role } = await requireOrgPermission(params.slug, "members:view");
 *
 * - not signed in / stale session -> sign-in, then back to `returnTo`
 * - unknown org or not a member   -> 404 (never reveals whether the organization exists)
 * - suspended organization        -> /access/suspended
 * - role lacks the permission     -> /access/forbidden
 */
export async function requireOrgPermission(
  slug: string,
  permission: Permission,
  returnTo: string = `/org/${encodeURIComponent(slug)}`,
): Promise<OrgAccess> {
  const result = await checkOrgPermission(slug, permission);
  switch (result.status) {
    case "ok":
      return { user: result.user, org: result.org, role: result.role };
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    case "not-found":
      notFound();
    case "suspended":
      redirect("/access/suspended");
    case "forbidden":
      redirect("/access/forbidden");
  }
}
