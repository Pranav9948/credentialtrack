/**
 * Stage 13.5 - the processor's view of PostgreSQL (design 10.2). Exactly the four functions the
 * `credentialtrack_integration_processor` role may execute (0054-0056):
 *
 *  T1 claim    app.processor_claim_events(1)          one event, 10-minute lease, new token
 *  T2 process  app.processor_process_event(id, token) ONE transaction: lease check on the real
 *              clock after the row lock, authorization re-check, handler, completion
 *  T3 fail     app.processor_fail_event(id, token, code, permanent)
 *  clean-up    app.processor_retention_cleanup()      Stage 13.6 Gate 5; not part of a run
 *
 * The worker passes only the event id and claim token. Organization, integration and acting
 * member come from the event and integration rows inside PostgreSQL (rule 6). Every connection
 * is checked to be the processor role before it is used; any other role is refused.
 */

export const PROCESSOR_ROLE = "credentialtrack_integration_processor";

/** Statement and lock timeouts of T2 (decision D4). */
export const PROCESS_STATEMENT_TIMEOUT = "30s";
export const PROCESS_LOCK_TIMEOUT = "5s";

export interface ClaimedEvent {
  eventId: string;
  claimToken: string;
  eventType: string;
}

export interface ProcessResult {
  /** `created` / `already_enrolled` for enrollments, `pong` for ping. Never ids. */
  outcome: string;
}

export interface FailResult {
  status: "retrying" | "failed" | "dead_lettered";
  nextAttemptAt: Date | null;
}

/** Most payloads purged, and most events deleted, by ONE clean-up call (0055). */
export const CLEANUP_BATCH_LIMIT = 5000;

/** What one clean-up call did, in ALL organizations. Counts only, never ids or values. */
export interface CleanupCounts {
  /** Payloads removed 30 days after the final status. At most CLEANUP_BATCH_LIMIT. */
  payloadsPurged: number;
  /**
   * Events deleted 180 days after the final status, with their attempts (not counted apart).
   * At most CLEANUP_BATCH_LIMIT. An event purged by the same call is in both numbers.
   */
  eventsDeleted: number;
  /** Expired API idempotency keys. No batch limit. */
  idempotencyKeysDeleted: number;
  /** Signing secrets erased and revoked after their overlap ended. No batch limit. */
  secretsRetired: number;
}

export interface ProcessorStore {
  /** T1: claims at most one due event, or null when nothing is due. */
  claimOne(): Promise<ClaimedEvent | null>;
  /** T2: handler + completion in one transaction; throws (rolled back) on any error. */
  process(event: ClaimedEvent): Promise<ProcessResult>;
  /** T3: records a failed attempt; throws claim_invalid when the claim is no longer ours. */
  fail(event: ClaimedEvent, code: string, permanent: boolean): Promise<FailResult>;
}

/** Separate from ProcessorStore: the event worker never sees the clean-up. */
export interface CleanupStore {
  /** ONE call of the retention clean-up: one statement, so all of it is saved or none of it. */
  cleanup(): Promise<CleanupCounts>;
}

/** The part of a pg client the store uses. */
export interface ProcessorClient {
  query<R extends Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: R[] }>;
  release(destroy?: boolean | Error): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
}

/** A connection in use. `lost`: it broke and must not get another statement, not even ROLLBACK. */
interface Connection extends Pick<ProcessorClient, "query"> {
  readonly lost: boolean;
  discard(reason: unknown): void;
}

/** The part of a pg pool the store uses. */
export interface ProcessorPool {
  connect(): Promise<ProcessorClient>;
}

export class ProcessorRoleError extends Error {
  constructor() {
    super("The event processor connection must use the processor database role");
    this.name = "ProcessorRoleError";
  }
}

export function createPgProcessorStore(pool: ProcessorPool): ProcessorStore & CleanupStore {
  const checked = new WeakSet<ProcessorClient>();

  /**
   * Lends one connection to `run` and always takes it back (same rules as the external API store).
   *
   * The pool listens for connection errors only while a connection is IDLE. Without a listener of
   * our own, a connection that breaks during an event would raise an uncaught "error" event and
   * end the whole process. A broken connection is closed, never reused; PostgreSQL then rolls its
   * open transaction back by itself.
   */
  async function withConnection<T>(run: (connection: Connection) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let broken: Error | undefined;
    const discard = (reason: unknown) => {
      broken ??= reason instanceof Error ? reason : new Error("The connection is not usable");
    };
    client.on("error", discard);
    const connection: Connection = {
      get lost() {
        return broken !== undefined;
      },
      discard,
      async query(text, params) {
        try {
          return await client.query(text, params);
        } catch (error) {
          if (!leavesConnectionUsable(error)) discard(error);
          throw error;
        }
      },
    };
    try {
      if (!checked.has(client)) {
        const { rows } = await connection.query<{ role: string }>("SELECT current_user AS role");
        if (rows[0]?.role !== PROCESSOR_ROLE) {
          const error = new ProcessorRoleError();
          discard(error);
          throw error;
        }
        checked.add(client);
      }
      return await run(connection);
    } finally {
      // In this order: the pool adds its own listener first, so there is no moment without one.
      client.release(broken);
      client.removeListener("error", discard);
    }
  }

  return {
    claimOne() {
      return withConnection(async (client) => {
        const { rows } = await client.query<{
          event_id: string;
          claim_token: string;
          event_type: string;
        }>("SELECT event_id, claim_token, event_type FROM app.processor_claim_events(1)");
        const row = rows[0];
        return row
          ? { eventId: row.event_id, claimToken: row.claim_token, eventType: row.event_type }
          : null;
      });
    },

    process(event) {
      return withConnection(async (client) => {
        try {
          await client.query("BEGIN");
          await client.query(`SET LOCAL statement_timeout = '${PROCESS_STATEMENT_TIMEOUT}'`);
          await client.query(`SET LOCAL lock_timeout = '${PROCESS_LOCK_TIMEOUT}'`);
          const { rows } = await client.query<{ r: Record<string, unknown> | null }>(
            "SELECT app.processor_process_event($1, $2) AS r",
            [event.eventId, event.claimToken],
          );
          // Success is reported only AFTER the commit (rule 9). If COMMIT itself fails the
          // outcome is unknown: the error propagates, and the later fail call is refused with
          // claim_invalid if the commit did happen.
          await client.query("COMMIT");
          return { outcome: safeOutcome(rows[0]?.r) };
        } catch (error) {
          // A connection that cannot even roll back is not reused.
          if (!client.lost) await client.query("ROLLBACK").catch(client.discard);
          throw error;
        }
      });
    },

    fail(event, code, permanent) {
      return withConnection(async (client) => {
        const { rows } = await client.query<{
          event_status: FailResult["status"];
          next_attempt_at: Date | null;
        }>("SELECT event_status, next_attempt_at FROM app.processor_fail_event($1, $2, $3, $4)", [
          event.eventId,
          event.claimToken,
          code,
          permanent,
        ]);
        return { status: rows[0].event_status, nextAttemptAt: rows[0].next_attempt_at };
      });
    },

    cleanup() {
      return withConnection(async (client) => {
        const { rows } = await client.query<{ r: Record<string, unknown> | null }>(
          "SELECT app.processor_retention_cleanup() AS r",
        );
        return cleanupCounts(rows[0]?.r);
      });
    },
  };
}

/** Only the known outcome words leave the store; the enrollment id stays in the database. */
function safeOutcome(result: Record<string, unknown> | null | undefined): string {
  const value = result?.outcome ?? result?.result;
  return value === "created" || value === "already_enrolled" || value === "pong" ? value : "done";
}

/** Copies the four known counts and nothing else. A missing count is an error, never a zero. */
function cleanupCounts(result: Record<string, unknown> | null | undefined): CleanupCounts {
  const count = (name: keyof CleanupCounts): number => {
    const value = result?.[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`The clean-up returned no valid count for ${name}`);
    }
    return value;
  };
  return {
    payloadsPurged: count("payloadsPurged"),
    eventsDeleted: count("eventsDeleted"),
    idempotencyKeysDeleted: count("idempotencyKeysDeleted"),
    secretsRetired: count("secretsRetired"),
  };
}

/**
 * Only an ordinary error that PostgreSQL itself sent leaves the connection usable. FATAL and PANIC
 * end it (a restart, or an administrator closed it), and an error without a severity comes from the
 * driver or the network.
 */
function leavesConnectionUsable(error: unknown): boolean {
  const severity = (error as { severity?: unknown } | null)?.severity;
  return typeof severity === "string" && severity !== "FATAL" && severity !== "PANIC";
}
