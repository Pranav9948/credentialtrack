import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { getDb } from "./client";

/**
 * Who is asking. Row-level security (drizzle/0002_rls.sql) uses these values to decide
 * which rows are visible. Anything not provided is unset, and RLS then fails closed.
 */
export interface DbContext {
  /** users.id of the signed-in user. */
  userId?: string;
  /** organizations.id of the organization in the URL (/org/<slug>). */
  organizationId?: string;
  /** Verified Cognito sub - only needed to create/update the user's own row at sign-in. */
  cognitoSub?: string;
}

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/**
 * Optional transaction settings. Default: PostgreSQL's READ COMMITTED, read-write.
 * Progress loaders use { isolationLevel: "repeatable read", accessMode: "read only" } so every
 * query in the transaction sees the SAME database snapshot.
 */
export interface TransactionOptions {
  isolationLevel?: "read committed" | "repeatable read" | "serializable";
  accessMode?: "read only" | "read write";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in a transaction with the RLS context set.
 *
 * - Settings are transaction-local (`set_config(..., true)`), so they can never leak to the
 *   next request that reuses the same pooled connection.
 * - Queries inside `fn` must STILL filter by organization_id explicitly; RLS is the
 *   second line of defense, not a replacement for correct queries.
 */
export async function withDbContext<T>(
  context: DbContext,
  fn: (tx: Transaction) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  for (const [key, value] of Object.entries({
    userId: context.userId,
    organizationId: context.organizationId,
  })) {
    if (value !== undefined && !UUID.test(value)) throw new Error(`Invalid ${key}`);
  }

  // Inside withDbSnapshot: the SAME transaction (and snapshot) for the SAME user and
  // organization; anything else is refused (never another identity in that transaction).
  const outer = snapshot.getStore();
  if (outer) {
    if (
      (context.userId ?? "") !== outer.userId ||
      (context.organizationId ?? "") !== outer.organizationId ||
      (context.cognitoSub ?? "") !== ""
    ) {
      throw new Error("Database context differs from the enclosing snapshot");
    }
    return fn(outer.tx);
  }

  return getDb().transaction(async (tx) => {
    await tx.execute(sql`
      SELECT set_config('app.user_id', ${context.userId ?? ""}, true),
             set_config('app.org_id', ${context.organizationId ?? ""}, true),
             set_config('app.cognito_sub', ${context.cognitoSub ?? ""}, true)
    `);
    return fn(tx);
  }, options);
}

const snapshot = new AsyncLocalStorage<{
  tx: Transaction;
  userId: string;
  organizationId: string;
}>();

/**
 * Stage 12.8 (evidence packs): runs `fn` - and every withDbContext call made inside it for the
 * SAME user and organization - in ONE read-only REPEATABLE READ transaction, so several existing
 * loaders read one consistent snapshot as that user (RLS and the trusted functions apply as
 * usual). A nested call for a different user or organization throws, and snapshots cannot be
 * nested. Read-only: a loader that tries to write is refused by PostgreSQL.
 */
export async function withDbSnapshot<T>(context: DbContext, fn: () => Promise<T>): Promise<T> {
  if (snapshot.getStore()) throw new Error("Snapshots cannot be nested");
  if (!context.userId || !context.organizationId)
    throw new Error("Snapshot needs a user and organization");
  return withDbContext(
    context,
    (tx) =>
      snapshot.run(
        { tx, userId: context.userId ?? "", organizationId: context.organizationId ?? "" },
        fn,
      ),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
