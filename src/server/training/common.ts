import "server-only";
import { z } from "zod";
import { ConflictError, databaseError } from "@/server/errors";

/**
 * Shared pieces of the training services (Stage 6.5): who is acting, input fields, and the
 * translation of unique-index violations into field errors.
 */

/**
 * The caller, AFTER the Stage 5 organization check (apiRoute's `org` option or
 * requireOrgPermission). Never built from request input: org.id comes from the database.
 */
export interface OrgActor {
  user: { id: string };
  org: { id: string };
}

/** RLS context: the verified user and organization (transaction-local settings). */
export const dbContext = (actor: OrgActor) => ({
  userId: actor.user.id,
  organizationId: actor.org.id,
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Required display name (same rule as the database CHECK constraint). */
export const nameField = z
  .string({ message: "Please enter a name." })
  .trim()
  .min(1, { message: "Please enter a name." })
  .max(200, { message: "Name must be 200 characters or fewer." })
  .refine((v) => !CONTROL_CHARS.test(v), { message: "Name contains invalid characters." });

/** Optional text: empty or whitespace-only becomes null (so it can also be cleared). */
export function optionalText(max: number, label: string, allowNewlines = false) {
  return z
    .string({ message: `${label} must be text.` })
    .trim()
    .max(max, { message: `${label} must be ${max} characters or fewer.` })
    .refine(
      (v) =>
        !(allowNewlines ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : CONTROL_CHARS).test(v),
      {
        message: `${label} contains invalid characters.`,
      },
    )
    .transform((v) => (v === "" ? null : v))
    .nullable();
}

export const idParam = z.uuid({ message: "Invalid ID." });

/** Unique-index violation on a known constraint -> 409 with a field error; otherwise null. */
export function conflictFor(
  error: unknown,
  constraints: Readonly<Record<string, { field: string; message: string }>>,
): ConflictError | null {
  const db = databaseError(error);
  if (db?.code !== "23505" || !db.constraint) return null;
  const known = constraints[db.constraint];
  return known
    ? new ConflictError(known.message, {
        fieldErrors: { [known.field]: known.message },
        cause: error,
      })
    : null;
}

/** Names of the fields whose value differs (for updates and audit details - never values). */
export function changedFields<I extends Record<string, unknown>>(
  current: Readonly<Record<string, unknown>>,
  input: I,
): (keyof I & string)[] {
  return (Object.keys(input) as (keyof I & string)[]).filter(
    (key) => input[key] !== undefined && input[key] !== current[key],
  );
}
