import "server-only";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import { auditEvents, organizations } from "@/server/db/schema";
import { NotFoundError } from "@/server/errors";
import { organizationInputSchema } from "./organizations";

/**
 * Organization settings (Stage 7.1): name, contact email and phone. Owners and admins only
 * (org:update; the database guard enforces it too). The slug (URL) never changes.
 */

/** The checked caller: verified user and organization ids (OrgAccess fits). */
type CheckedCaller = { user: { id: string }; org: { id: string } };

export interface OrgSettings {
  name: string;
  slug: string;
  contactEmail: string | null;
  contactPhone: string | null;
}

const optional = (schema: z.ZodString) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? null : v), schema.nullable());

export const orgSettingsSchema = z
  .object({
    name: organizationInputSchema.shape.name,
    contactEmail: optional(
      z
        .string({ message: "Please enter a valid email address." })
        .trim()
        .max(320, { message: "Email must be 320 characters or fewer." })
        .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, { message: "Please enter a valid email address." }),
    ),
    contactPhone: optional(
      z
        .string({ message: "Please enter a valid phone number." })
        .trim()
        .regex(/^\+?[0-9 ()-]{6,30}$/, {
          message: "Use digits, spaces, +, - and brackets (6 to 30 characters).",
        })
        .refine((v) => v.replace(/[^0-9]/g, "").length >= 6, {
          message: "A phone number needs at least 6 digits.",
        }),
    ),
  })
  .strict();

export type OrgSettingsInput = z.infer<typeof orgSettingsSchema>;

const columns = {
  name: organizations.name,
  slug: organizations.slug,
  contactEmail: organizations.contactEmail,
  contactPhone: organizations.contactPhone,
};

export async function getOrgSettings(caller: CheckedCaller): Promise<OrgSettings> {
  const [row] = await withDbContext(
    { userId: caller.user.id, organizationId: caller.org.id },
    (tx) =>
      tx.select(columns).from(organizations).where(eq(organizations.id, caller.org.id)).limit(1),
  );
  if (!row) throw new NotFoundError("Organization not found.");
  return row;
}

/** Saves the changed fields; audit organization.updated with the field names (never values). */
export async function updateOrgSettings(
  caller: CheckedCaller,
  input: OrgSettingsInput,
): Promise<{ settings: OrgSettings; changed: string[] }> {
  return withDbContext({ userId: caller.user.id, organizationId: caller.org.id }, async (tx) => {
    const [current] = await tx
      .select(columns)
      .from(organizations)
      .where(eq(organizations.id, caller.org.id))
      .for("update")
      .limit(1);
    if (!current) throw new NotFoundError("Organization not found.");

    const changed = (["name", "contactEmail", "contactPhone"] as const).filter(
      (field) => input[field] !== current[field],
    );
    if (changed.length === 0) return { settings: current, changed: [] };

    const set = Object.fromEntries(changed.map((field) => [field, input[field]]));
    const [settings] = await tx
      .update(organizations)
      .set(set)
      .where(eq(organizations.id, caller.org.id))
      .returning(columns);
    if (!settings) throw new NotFoundError("Organization not found.");

    await tx.insert(auditEvents).values({
      organizationId: caller.org.id,
      actorUserId: caller.user.id,
      action: "organization.updated",
      targetType: "organization",
      targetId: caller.org.id,
      details: { fields: changed },
    });
    return { settings, changed: [...changed] };
  });
}
