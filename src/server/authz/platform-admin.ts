import "server-only";
import { eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { getSession } from "@/server/auth/current-user";
import { nowSeconds } from "@/server/auth/crypto";
import type { Session } from "@/server/auth/session";
import { withDbContext } from "@/server/db/context";
import { users } from "@/server/db/schema";

/**
 * Platform Admin access (Step 5.7).
 *
 * The ONLY source of truth is users.is_platform_admin in PostgreSQL, read fresh on every
 * request - never the session, a cookie or Cognito. PostgreSQL's own RLS helper
 * app.is_platform_admin() reads the same flag, so the database grants admin powers only
 * to real admins even if application code were wrong.
 *
 * The flag can only be changed by the administrator CLI (npm run admin:grant / admin:revoke).
 */
export interface PlatformAdmin {
  user: { id: string; sub: string; email: string; name: string };
}

export type PlatformAdminResult =
  | ({ status: "ok" } & PlatformAdmin)
  | { status: "unauthenticated" }
  | { status: "stale-session" }
  | { status: "not-admin" };

/** Reads the flag for the user (RLS lets a user read their own row). */
export async function isPlatformAdmin(userId: string): Promise<boolean> {
  const rows = await withDbContext({ userId }, (tx) =>
    tx
      .select({ isPlatformAdmin: users.isPlatformAdmin })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
  );
  return rows[0]?.isPlatformAdmin === true;
}

export async function evaluatePlatformAdmin(
  session: Session | null,
  lookup: (userId: string) => Promise<boolean> = isPlatformAdmin,
): Promise<PlatformAdminResult> {
  if (!session || session.accessTokenExpiresAt <= nowSeconds())
    return { status: "unauthenticated" };
  const userId = session.user.dbUserId;
  if (!userId) return { status: "stale-session" };
  if (!(await lookup(userId))) return { status: "not-admin" };
  return {
    status: "ok",
    user: { id: userId, sub: session.user.sub, email: session.user.email, name: session.user.name },
  };
}

/** Non-throwing check for Server Actions. */
export async function checkPlatformAdmin(): Promise<PlatformAdminResult> {
  return evaluatePlatformAdmin(await getSession());
}

/**
 * Use at the top of every /admin page. Not signed in -> sign-in; not an admin -> 404
 * (the admin area is not advertised to normal users).
 */
export async function requirePlatformAdmin(returnTo = "/admin"): Promise<PlatformAdmin> {
  const result = await checkPlatformAdmin();
  switch (result.status) {
    case "ok":
      return { user: result.user };
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    case "not-admin":
      notFound();
  }
}
