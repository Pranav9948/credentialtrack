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

  async function assertRole(client: ProcessorClient) {
    if (checked.has(client)) return;
    const { rows } = await client.query<{ role: string }>("SELECT current_user AS role");
    if (rows[0]?.role !== PROCESSOR_ROLE) throw new ProcessorRoleError();
    checked.add(client);
  }

  /** One statement on a checked connection; a broken connection is not returned to the pool. */
  async function single<T>(run: (client: ProcessorClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await assertRole(client);
      return await run(client);
    } catch (error) {
      if (!hasSqlState(error)) broken = error as Error;
      throw error;
    } finally {
      client.release(broken);
    }
  }

  return {
    claimOne() {
      return single(async (client) => {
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

    async process(event) {
      const client = await pool.connect();
      let broken: Error | undefined;
      let open = false;
      try {
        await client.query("BEGIN");
        open = true;
        await client.query(`SET LOCAL statement_timeout = '${PROCESS_STATEMENT_TIMEOUT}'`);
        await client.query(`SET LOCAL lock_timeout = '${PROCESS_LOCK_TIMEOUT}'`);
        await assertRole(client);
        const { rows } = await client.query<{ r: Record<string, unknown> | null }>(
          "SELECT app.processor_process_event($1, $2) AS r",
          [event.eventId, event.claimToken],
        );
        // Success is reported only AFTER the commit (rule 9). If COMMIT itself fails the
        // outcome is unknown: the error propagates, and the later fail call is refused with
        // claim_invalid if the commit did happen.
        await client.query("COMMIT");
        open = false;
        return { outcome: safeOutcome(rows[0]?.r) };
      } catch (error) {
        if (open) await client.query("ROLLBACK").catch(() => undefined);
        if (!hasSqlState(error)) broken = error as Error;
        throw error;
      } finally {
        client.release(broken);
      }
    },

    fail(event, code, permanent) {
      return single(async (client) => {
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
      return single(async (client) => {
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
 * An error SENT BY PostgreSQL (it carries a severity and a SQLSTATE): the connection is still
 * usable. Anything else (a socket error such as EPIPE, a timeout) may mean a broken connection,
 * which is then destroyed instead of returned to the pool.
 */
function hasSqlState(error: unknown): boolean {
  const e = error as { code?: unknown; severity?: unknown } | null;
  return (
    typeof e?.severity === "string" && typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)
  );
}
