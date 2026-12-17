import "server-only";
import type { AuthorizationSnapshot } from "./access";

/**
 * The external API's view of PostgreSQL (Stage 13.7): exactly the twelve functions the
 * `credentialtrack_integration_api` role may execute (0050, 0055). The role has no rights on any
 * table. Every connection is checked to be this role before it is used.
 */
export const API_ROLE = "credentialtrack_integration_api";
export const API_STATEMENT_TIMEOUT = "10s";
/** Longest wait for a lock, e.g. for the same Idempotency-Key or for the event. */
export const API_LOCK_TIMEOUT = "5s";
/** Longest time for the first access check. It reads a few rows by key, so 3 seconds is much. */
export const API_ACCESS_TIMEOUT = "3s";

/** Whose request this is. Only from the authorizer's client id and the PostgreSQL snapshot. */
export interface ApiContext {
  clientId: string;
  integrationId: string;
  organizationId: string;
  actingUserId: string;
}

export interface Page {
  after: string | null;
  limit: number;
}

export interface EventSummary {
  eventId: string;
  type: string;
  status: string;
  attempts: number;
  replayCount: number;
  receivedAt: string;
  completedAt: string | null;
  lastErrorCode: string | null;
}
export interface EventDetail extends EventSummary {
  result: { enrollmentId?: string; outcome?: string } | null;
  attemptHistory: {
    attemptNo: number;
    replayNo: number;
    startedAt: string;
    finishedAt: string | null;
    outcome: string | null;
    errorCode: string | null;
  }[];
}
export interface MemberItem {
  memberId: string;
  role: string;
  status: string;
}
export interface EnrollmentItem {
  enrollmentId: string;
  cohortId: string;
  learnerId: string;
  status: string;
  enrolledAt: string;
  completedAt: string | null;
  withdrawnAt: string | null;
}
export interface CertificateItem {
  certificateId: string;
  learnerId: string;
  programId: string;
  status: string;
  issuedAt: string;
  expiresAt: string | null;
}

export type IdempotencyState =
  | { state: "started" | "in_progress" | "mismatch" }
  | { state: "completed"; status: number; body: unknown };

/** The calls inside one transaction. */
export interface ApiTransaction {
  /** Reads the newest committed access data, also after waiting for a lock. */
  snapshot(clientId: string): Promise<AuthorizationSnapshot | null>;
  me(): Promise<{ integrationName: string; organizationName: string } | null>;
  listEvents(f: { status: string | null; type: string | null } & Page): Promise<EventSummary[]>;
  getEvent(eventId: string): Promise<EventDetail | null>;
  /** Locks the event until the transaction ends. */
  replayEvent(eventId: string): Promise<void>;
  listMembers(f: { role: string | null } & Page): Promise<MemberItem[]>;
  listEnrollments(f: { cohortId: string | null } & Page): Promise<EnrollmentItem[]>;
  enroll(
    cohortId: string,
    learnerId: string,
  ): Promise<{ enrollmentId: string; outcome: "created" | "already_enrolled" }>;
  listCertificates(
    f: { status: string | null; issuedSince: string | null } & Page,
  ): Promise<CertificateItem[]>;
  getCertificate(certificateId: string): Promise<CertificateItem | null>;
  /** Waits for a running request with the same key, then reports what it stored. */
  beginKey(key: string, methodPath: string, requestSha256: string): Promise<IdempotencyState>;
  finishKey(key: string, status: number, body: unknown): Promise<void>;
}

export interface ApiStore {
  snapshot(clientId: string): Promise<AuthorizationSnapshot | null>;
  /** One READ COMMITTED transaction. Any error thrown by `run` rolls all of it back. */
  transaction<T>(context: ApiContext, run: (tx: ApiTransaction) => Promise<T>): Promise<T>;
}

/** COMMIT was sent but not confirmed: the change may or may not be saved. */
export class CommitUnknownError extends Error {
  constructor(options: { cause: unknown }) {
    super("The commit was not confirmed", options);
    this.name = "CommitUnknownError";
  }
}

export class ApiRoleError extends Error {
  constructor() {
    super("The external API connection must use the API database role");
    this.name = "ApiRoleError";
  }
}

type Row = Record<string, unknown>;

export interface ApiClient {
  query<R extends Row>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
  release(destroy?: boolean | Error): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
}
export interface ApiPool {
  connect(): Promise<ApiClient>;
}
type Queryable = Pick<ApiClient, "query">;

/** A connection in use. `discard`: do not give it back to the pool for another request. */
interface Connection extends Queryable {
  readonly lost: boolean;
  discard(reason: unknown): void;
}

/** The one time format of the API: UTC with milliseconds, e.g. 2026-12-17T09:30:00.000Z. */
const iso = (value: unknown) => new Date(value as Date | string).toISOString();
const isoOrNull = (value: unknown) => (value === null ? null : iso(value));

const toEvent = (r: Row): EventSummary => ({
  eventId: r.event_id as string,
  type: r.event_type as string,
  status: r.status as string,
  attempts: Number(r.attempts),
  replayCount: Number(r.replay_count),
  receivedAt: iso(r.received_at),
  completedAt: isoOrNull(r.completed_at),
  lastErrorCode: r.last_error_code as string | null,
});

const toCertificate = (r: Row): CertificateItem => ({
  certificateId: r.certificate_id as string,
  learnerId: r.learner_id as string,
  programId: r.program_id as string,
  status: r.status as string,
  issuedAt: iso(r.issued_at),
  expiresAt: isoOrNull(r.expires_at),
});

/** Only the known fields of the stored result leave the store. */
function toResult(value: unknown): EventDetail["result"] {
  if (typeof value !== "object" || value === null) return null;
  const { enrollmentId, outcome } = value as Row;
  return {
    ...(typeof enrollmentId === "string" ? { enrollmentId } : {}),
    ...(typeof outcome === "string" ? { outcome } : {}),
  };
}

/** PostgreSQL writes the times inside this JSON in its own format; here they become ours. */
const toAttempt = (r: Row): EventDetail["attemptHistory"][number] => ({
  attemptNo: Number(r.attemptNo),
  replayNo: Number(r.replayNo),
  startedAt: iso(r.startedAt),
  finishedAt: isoOrNull(r.finishedAt ?? null),
  outcome: (r.outcome ?? null) as string | null,
  errorCode: (r.errorCode ?? null) as string | null,
});

async function readSnapshot(
  client: Queryable,
  clientId: string,
): Promise<AuthorizationSnapshot | null> {
  const { rows } = await client.query("SELECT * FROM app.api_authorization_snapshot($1)", [
    clientId,
  ]);
  const r = rows[0];
  return r
    ? {
        clientStatus: r.client_status as string,
        integrationId: r.integration_id as string,
        integrationStatus: r.integration_status as string,
        organizationId: r.organization_id as string,
        organizationStatus: r.organization_status as string,
        scopes: r.scopes as string[],
        actingUserId: r.acting_user_id as string,
        actingMemberRole: r.acting_member_role as string | null,
        actingMemberStatus: r.acting_member_status as string | null,
      }
    : null;
}

function transactionCalls(client: Queryable): ApiTransaction {
  const rows = async (text: string, params: unknown[] = []) =>
    (await client.query(text, params)).rows;
  return {
    snapshot: (clientId) => readSnapshot(client, clientId),
    async me() {
      const [r] = await rows("SELECT integration_name, organization_name FROM app.api_me()");
      return r
        ? {
            integrationName: r.integration_name as string,
            organizationName: r.organization_name as string,
          }
        : null;
    },
    async listEvents(f) {
      const found = await rows("SELECT * FROM app.api_list_events($1, $2, $3::uuid, $4)", [
        f.status,
        f.type,
        f.after,
        f.limit,
      ]);
      return found.map(toEvent);
    },
    async getEvent(eventId) {
      const [r] = await rows("SELECT * FROM app.api_get_event($1::uuid)", [eventId]);
      return r
        ? {
            ...toEvent(r),
            result: toResult(r.result_ref),
            attemptHistory: (r.attempt_history as Row[]).map(toAttempt),
          }
        : null;
    },
    async replayEvent(eventId) {
      const [r] = await rows("SELECT app.api_replay_event($1::uuid) AS status", [eventId]);
      if (r?.status !== "pending") throw new Error("Unexpected replay result");
    },
    async listMembers(f) {
      const found = await rows("SELECT * FROM app.api_list_members($1, $2::uuid, $3)", [
        f.role,
        f.after,
        f.limit,
      ]);
      return found.map((r) => ({
        memberId: r.user_id as string,
        role: r.role as string,
        status: r.status as string,
      }));
    },
    async listEnrollments(f) {
      const found = await rows("SELECT * FROM app.api_list_enrollments($1::uuid, $2::uuid, $3)", [
        f.cohortId,
        f.after,
        f.limit,
      ]);
      return found.map((r) => ({
        enrollmentId: r.enrollment_id as string,
        cohortId: r.cohort_id as string,
        learnerId: r.learner_id as string,
        status: r.status as string,
        enrolledAt: iso(r.enrolled_at),
        completedAt: isoOrNull(r.completed_at),
        withdrawnAt: isoOrNull(r.withdrawn_at),
      }));
    },
    async enroll(cohortId, learnerId) {
      const [r] = await rows(
        "SELECT enrollment_id, outcome FROM app.api_enroll_learner($1::uuid, $2::uuid)",
        [cohortId, learnerId],
      );
      if (!r?.enrollment_id || (r.outcome !== "created" && r.outcome !== "already_enrolled")) {
        throw new Error("Unexpected enrollment result");
      }
      return { enrollmentId: r.enrollment_id as string, outcome: r.outcome };
    },
    async listCertificates(f) {
      const found = await rows(
        "SELECT * FROM app.api_list_certificates($1, $2::timestamptz, $3::uuid, $4)",
        [f.status, f.issuedSince, f.after, f.limit],
      );
      return found.map(toCertificate);
    },
    async getCertificate(certificateId) {
      const [r] = await rows("SELECT * FROM app.api_get_certificate($1::uuid)", [certificateId]);
      return r ? toCertificate(r) : null;
    },
    async beginKey(key, methodPath, requestSha256) {
      const [r] = await rows("SELECT * FROM app.api_idempotency_begin($1, $2, $3)", [
        key,
        methodPath,
        requestSha256,
      ]);
      if (r?.state === "completed") {
        return { state: "completed", status: Number(r.response_status), body: r.response_body };
      }
      if (r?.state === "started" || r?.state === "in_progress" || r?.state === "mismatch") {
        return { state: r.state };
      }
      throw new Error("Unexpected idempotency state");
    },
    async finishKey(key, status, body) {
      await rows("SELECT app.api_idempotency_finish($1, $2::smallint, $3::jsonb)", [
        key,
        status,
        JSON.stringify(body),
      ]);
    },
  };
}

export function createPgApiStore(pool: ApiPool): ApiStore {
  const checked = new WeakSet<ApiClient>();

  /**
   * Lends one connection to `run` and always takes it back.
   *
   * The pool listens for connection errors only while a connection is IDLE. Without a listener of
   * our own, a connection that breaks during a request would raise an uncaught "error" event and
   * end the whole process instead of giving an answer. A broken connection is closed, never reused;
   * PostgreSQL then rolls its open transaction back by itself.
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
        if (rows[0]?.role !== API_ROLE) {
          const error = new ApiRoleError();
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

  async function rollback(connection: Connection) {
    if (connection.lost) return;
    // A connection that cannot even roll back is not reused.
    await connection.query("ROLLBACK").catch(connection.discard);
  }

  return {
    snapshot: (clientId) =>
      withConnection(async (connection) => {
        try {
          // A transaction, so that the time limit ends with it and never reaches other requests.
          await connection.query(`BEGIN; SET LOCAL statement_timeout = '${API_ACCESS_TIMEOUT}'`);
          const snapshot = await readSnapshot(connection, clientId);
          await connection.query("COMMIT");
          return snapshot;
        } catch (error) {
          await rollback(connection);
          throw error;
        }
      }),

    transaction: (context, run) =>
      withConnection(async (connection) => {
        let result;
        try {
          // READ COMMITTED on purpose: every statement after a wait sees what was committed
          // meanwhile. The second access check and the stored answer both depend on it.
          await connection.query("BEGIN ISOLATION LEVEL READ COMMITTED");
          await connection.query(
            `SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true),
                    set_config('app.user_id', $3, true), set_config('app.org_id', $4, true),
                    set_config('app.integration_id', $5, true),
                    set_config('app.integration_client_id', $6, true)`,
            [
              API_STATEMENT_TIMEOUT,
              API_LOCK_TIMEOUT,
              context.actingUserId,
              context.organizationId,
              context.integrationId,
              context.clientId,
            ],
          );
          result = await run(transactionCalls(connection));
        } catch (error) {
          await rollback(connection);
          throw error;
        }
        try {
          await connection.query("COMMIT");
        } catch (error) {
          connection.discard(error);
          throw new CommitUnknownError({ cause: error });
        }
        return result;
      }),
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
