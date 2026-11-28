import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import { ConflictError, databaseError } from "@/server/errors";
import { auditEvents, memberships, organizations, type MemberRole } from "@/server/db/schema";
import { SLUG_PATTERN } from "./slug";

/** Slugs that would be confusing as organization URLs. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "app",
  "auth",
  "help",
  "login",
  "logout",
  "new",
  "org",
  "orgs",
  "settings",
  "support",
  "www",
]);

/** Server-side validation for creating an organization (same slug rule as the database). */
export const organizationInputSchema = z.object({
  name: z
    .string({ message: "Please enter a name." })
    .trim()
    .min(1, { message: "Please enter a name." })
    .max(100, { message: "Name must be 100 characters or fewer." })
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), {
      message: "Name contains invalid characters.",
    }),
  slug: z
    .string({ message: "Please choose a URL." })
    .trim()
    .toLowerCase()
    .refine((v) => SLUG_PATTERN.test(v) && !v.includes("--"), {
      message:
        "Use 3-40 lowercase letters, numbers or hyphens, starting and ending with a letter or number.",
    })
    .refine((v) => !RESERVED_SLUGS.has(v), {
      message: "That URL is reserved. Please choose another.",
    }),
});

export type OrganizationInput = z.infer<typeof organizationInputSchema>;

export class SlugTakenError extends ConflictError {
  constructor() {
    super("That URL is already taken. Please choose another.", {
      fieldErrors: { slug: "That URL is already taken. Please choose another." },
    });
    this.name = "SlugTakenError";
  }
}

/** PostgreSQL unique violation on a specific constraint (Drizzle wraps the driver error). */
function isUniqueViolation(error: unknown, constraint: string): boolean {
  const db = databaseError(error);
  return db?.code === "23505" && db.constraint === constraint;
}

/**
 * Creates an organization with the caller as its first owner - ONE transaction:
 *   1. organization row   (RLS: created_by must be the caller, status must be active)
 *   2. owner membership   (RLS: creator of an organization that has no members yet)
 *   3. audit event        (RLS: actor is the caller, member of this organization)
 * If anything fails, nothing is saved. Duplicate slugs (any letter case) are rejected by the
 * database's unique index, so two simultaneous requests can never both succeed.
 */
export async function createOrganization(
  userId: string,
  input: OrganizationInput,
): Promise<{ id: string; slug: string }> {
  const id = randomUUID();
  try {
    await withDbContext({ userId, organizationId: id }, async (tx) => {
      // No .returning(): the creator cannot see the organization until step 2.
      await tx.insert(organizations).values({
        id,
        name: input.name,
        slug: input.slug,
        createdByUserId: userId,
      });
      await tx.insert(memberships).values({ organizationId: id, userId, role: "owner" });
      await tx.insert(auditEvents).values({
        organizationId: id,
        actorUserId: userId,
        action: "organization.created",
        targetType: "organization",
        targetId: id,
        details: { name: input.name, slug: input.slug },
      });
    });
  } catch (error) {
    if (isUniqueViolation(error, "organizations_slug_key")) throw new SlugTakenError();
    throw error;
  }
  return { id, slug: input.slug };
}

export interface MyOrganization {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  role: MemberRole;
}

/** Organizations the user is an active member of (explicit user filter + RLS). */
export async function listMyOrganizations(userId: string): Promise<MyOrganization[]> {
  return withDbContext({ userId }, (tx) =>
    tx
      .select({
        id: organizations.id,
        slug: organizations.slug,
        name: organizations.name,
        status: organizations.status,
        role: memberships.role,
      })
      .from(memberships)
      .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
      .where(and(eq(memberships.userId, userId), eq(memberships.status, "active")))
      .orderBy(asc(organizations.name)),
  );
}
