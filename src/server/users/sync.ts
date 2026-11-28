import "server-only";
import { eq, sql } from "drizzle-orm";
import { withDbContext } from "@/server/db/context";
import { users } from "@/server/db/schema";

/** The verified identity claims we use from Cognito's ID token. */
export interface CognitoIdentity {
  sub: string;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
}

const EMAIL = /^[^@\s]+@[^@\s]+$/;

/**
 * The email to store, or null.
 * Only when Cognito says email_verified === true (strictly the boolean, not "true").
 */
export function verifiedEmailFrom(identity: CognitoIdentity): string | null {
  if (identity.email_verified !== true || typeof identity.email !== "string") return null;
  const email = identity.email.trim();
  return email.length > 0 && email.length <= 320 && EMAIL.test(email) ? email : null;
}

/** Display name: trimmed, control characters removed, max 100 characters. */
export function nameFrom(identity: CognitoIdentity): string {
  if (typeof identity.name !== "string") return "";
  return identity.name
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 100);
}

/**
 * Creates or updates the signed-in user's row (Step 5.3), matched ONLY by Cognito `sub`.
 *
 * - email: the verified email, or NULL when unverified (turns off invitation matching).
 * - name / last_sign_in_at: refreshed on every sign-in.
 * - is_platform_admin: never written here (and the database refuses if anyone tries).
 *
 * Runs as the restricted app role with only `app.cognito_sub` set, so RLS lets it touch
 * this user's own row and nothing else.
 */
export async function syncUserFromCognito(identity: CognitoIdentity): Promise<{ id: string }> {
  const sub = identity.sub;
  if (typeof sub !== "string" || sub.length === 0 || sub.length > 128) {
    throw new Error("Invalid Cognito subject");
  }
  const email = verifiedEmailFrom(identity);
  const name = nameFrom(identity);

  const [row] = await withDbContext({ cognitoSub: sub }, (tx) =>
    tx
      .insert(users)
      .values({ cognitoSub: sub, email, name, lastSignInAt: sql`now()` })
      .onConflictDoUpdate({
        target: users.cognitoSub,
        // Explicit list: is_platform_admin and cognito_sub are deliberately absent.
        set: { email, name, lastSignInAt: sql`now()` },
      })
      .returning({ id: users.id }),
  );

  if (!row) throw new Error("User sync returned no row");
  return row;
}

/** Updates the user's name after a profile change (matched by sub, as the user themselves). */
export async function updateUserNameInDb(sub: string, name: string): Promise<void> {
  await withDbContext({ cognitoSub: sub }, (tx) =>
    tx.update(users).set({ name }).where(eq(users.cognitoSub, sub)),
  );
}
