import "server-only";
import { AUTOMATION_JOBS, dbJobName, type AutomationJob } from "./routes";

/**
 * PostgreSQL side of the Automation API (Stage 15.4). The connection uses the login role
 * `credentialtrack_automation`, which may ONLY execute the app.automation_* functions and the
 * two existing batch jobs (migration 0060). None of them takes an organization id: each one
 * works across organizations by itself and returns ids or counts only.
 *
 * Fenced job transaction (design 6, approved C2):
 *   1. app.automation_job_begin runs and commits in its OWN transaction;
 *   2. the job function and app.automation_job_finish run together in ONE transaction;
 *   3. if job_finish returns false (a newer execution took the run over), that transaction is
 *      ROLLED BACK completely - none of this worker's changes are kept - and the caller answers
 *      409 superseded.
 */
export const AUTOMATION_ROLE = "credentialtrack_automation";
/** Below the role's own 60 s limits and the Lambda's 30 s timeout. */
export const AUTOMATION_STATEMENT_TIMEOUT = "25s";

type Row = Record<string, unknown>;

export interface AutomationClient {
  query<R extends Row>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
  release(destroy?: boolean | Error): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
}
export interface AutomationPool {
  connect(): Promise<AutomationClient>;
}

export class AutomationRoleError extends Error {
  constructor() {
    super("The Automation API connection must use the automation database role");
    this.name = "AutomationRoleError";
  }
}

/** COMMIT was sent but not confirmed: the change may or may not be saved. */
export class AutomationCommitUnknownError extends Error {
  constructor(options: { cause: unknown }) {
    super("The commit was not confirmed", options);
    this.name = "AutomationCommitUnknownError";
  }
}

export type JobBegin =
  | { state: "started"; runId: string; execution: number }
  | { state: "busy"; runId: string; execution: number }
  | { state: "done"; runId: string; execution: number; result: unknown };

/** One job batch: the function's counts (camelCase numbers) and whether more work is left. */
export interface JobBatch {
  counts: Record<string, number>;
  more: boolean;
}

export type FencedOutcome =
  | { finished: true; batch: JobBatch }
  /** job_finish returned false: everything was rolled back. */
  | { finished: false };

export interface ClaimedDelivery {
  deliveryId: string;
  claimToken: string;
  attempt: number;
  organizationId: string;
  endpointId: string;
  url: string;
  eventId: string;
  eventType: string;
  occurredAt: Date;
  data: unknown;
}

export interface SealedDeliverySecret {
  secretId: string;
  version: number;
  encryptedDataKey: Buffer;
  iv: Buffer;
  ciphertext: Buffer;
  authTag: Buffer;
}

export interface ClaimedEmail {
  emailId: string;
  claimToken: string;
  /** 1 = first attempt (counted by the claim). */
  attempt: number;
  organizationSlug: string;
  recipientEmail: string;
  notificationKind: string;
  template: string;
}

export interface AutomationStore {
  /** `SELECT 1` as the automation role. */
  ping(): Promise<void>;
  beginJob(job: AutomationJob, idempotencyKey: string): Promise<JobBegin>;
  /** Steps 2-3 of the fence. Throws (rolled back) when the job function fails. */
  runFencedJob(
    job: AutomationJob,
    batchSize: number,
    run: { runId: string; execution: number },
  ): Promise<FencedOutcome>;
  /** Records a failed execution (own transaction). false: fenced out or finished already. */
  failJob(run: { runId: string; execution: number }, errorCode: string): Promise<boolean>;
  claimDeliveries(limit: number): Promise<ClaimedDelivery[]>;
  /** Throws a database error with message `claim_lost` when the claim is no longer current. */
  deliverySecrets(deliveryId: string, claimToken: string): Promise<SealedDeliverySecret[]>;
  recordDeliveryResult(input: {
    deliveryId: string;
    claimToken: string;
    httpStatus: number | null;
    errorCode: string | null;
    durationMs: number;
  }): Promise<{ status: string; nextAttemptAt: Date | null }>;
  recordWorkflowError(workflow: string, errorCode: string): Promise<boolean>;
  claimEmails(limit: number): Promise<ClaimedEmail[]>;
  recordEmailResult(input: {
    emailId: string;
    claimToken: string;
    outcome: "sent" | "retryable" | "permanent" | "unknown";
    errorCode: string | null;
    providerMessageId: string | null;
  }): Promise<{ status: string }>;
}

// ------------------------------------------------------------------------ job results

const camel = (name: string) => name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** The single row of a job function as counts; anything unexpected is an error. */
export function toJobBatch(job: AutomationJob, batchSize: number, row: unknown): JobBatch {
  if (row === null || typeof row !== "object") {
    throw new Error("Unexpected result of an automation job");
  }
  const counts: Record<string, number> = {};
  for (const [name, value] of Object.entries(row as Row)) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error("Unexpected result of an automation job");
    }
    counts[camel(name)] = value;
  }
  // The column that says "the batch was full, so call again".
  const full = (name: string) => {
    if (!(name in counts)) throw new Error("Unexpected result of an automation job");
    return counts[name] >= batchSize;
  };
  let more: boolean;
  switch (job) {
    case "certificate-expiry-flags":
      more = full("flagged");
      break;
    case "retention-cleanup":
      more = Object.values(counts).some((n) => n >= batchSize);
      break;
    default:
      more = full("checked");
  }
  return { counts, more };
}

// ------------------------------------------------------------------------ the pg store

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Connection {
  readonly lost: boolean;
  discard(reason: unknown): void;
  query<R extends Row>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

/** Only an ordinary error PostgreSQL itself sent leaves the connection usable. */
function leavesConnectionUsable(error: unknown): boolean {
  const severity = (error as { severity?: unknown } | null)?.severity;
  return typeof severity === "string" && severity !== "FATAL" && severity !== "PANIC";
}

export function createPgAutomationStore(pool: AutomationPool): AutomationStore {
  const checked = new WeakSet<AutomationClient>();

  /** Lends one connection and always takes it back; a broken one is closed, never reused. */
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
        if (rows[0]?.role !== AUTOMATION_ROLE) {
          const error = new AutomationRoleError();
          discard(error);
          throw error;
        }
        checked.add(client);
      }
      return await run(connection);
    } finally {
      client.release(broken);
      client.removeListener("error", discard);
    }
  }

  /**
   * One transaction. `run` returns [result, commit]: commit=false rolls back on purpose (the
   * fence). Any error rolls back too.
   */
  function transaction<T>(run: (connection: Connection) => Promise<[T, boolean]>): Promise<T> {
    return withConnection(async (connection) => {
      let result: T;
      let commit: boolean;
      try {
        await connection.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await connection.query("SELECT set_config('statement_timeout', $1, true)", [
          AUTOMATION_STATEMENT_TIMEOUT,
        ]);
        [result, commit] = await run(connection);
      } catch (error) {
        if (!connection.lost) await connection.query("ROLLBACK").catch(connection.discard);
        throw error;
      }
      if (!commit) {
        await connection.query("ROLLBACK").catch(connection.discard);
        return result;
      }
      try {
        await connection.query("COMMIT");
      } catch (error) {
        connection.discard(error);
        throw new AutomationCommitUnknownError({ cause: error });
      }
      return result;
    });
  }

  const single = <T>(run: (connection: Connection) => Promise<T>) =>
    transaction(async (connection) => [await run(connection), true] as [T, boolean]);

  return {
    ping: () =>
      single(async (connection) => {
        await connection.query("SELECT 1");
      }),

    beginJob: (job, idempotencyKey) =>
      single(async (connection) => {
        const { rows } = await connection.query<{
          run_id: string;
          execution: number;
          state: string;
          result: unknown;
        }>("SELECT run_id, execution, state, result FROM app.automation_job_begin($1, $2)", [
          dbJobName(job),
          idempotencyKey,
        ]);
        const row = rows[0];
        if (!row || !UUID.test(row.run_id) || !Number.isSafeInteger(row.execution)) {
          throw new Error("Unexpected result of app.automation_job_begin");
        }
        const base = { runId: row.run_id, execution: row.execution };
        if (row.state === "started" || row.state === "busy") return { state: row.state, ...base };
        if (row.state === "done") return { state: "done", ...base, result: row.result };
        throw new Error("Unexpected result of app.automation_job_begin");
      }),

    runFencedJob: (job, batchSize, run) =>
      transaction<FencedOutcome>(async (connection) => {
        // The function name comes from the fixed AUTOMATION_JOBS table, never from input.
        const { rows } = await connection.query(`SELECT * FROM ${AUTOMATION_JOBS[job]}($1)`, [
          batchSize,
        ]);
        const batch = toJobBatch(job, batchSize, rows[0]);
        const finish = await connection.query<{ ok: boolean }>(
          "SELECT app.automation_job_finish($1, $2, true, $3, NULL) AS ok",
          [run.runId, run.execution, JSON.stringify(batch)],
        );
        if (finish.rows[0]?.ok !== true) return [{ finished: false }, false];
        return [{ finished: true, batch }, true];
      }),

    failJob: (run, errorCode) =>
      single(async (connection) => {
        const { rows } = await connection.query<{ ok: boolean }>(
          "SELECT app.automation_job_finish($1, $2, false, NULL, $3) AS ok",
          [run.runId, run.execution, errorCode],
        );
        return rows[0]?.ok === true;
      }),

    claimDeliveries: (limit) =>
      single(async (connection) => {
        const { rows } = await connection.query<Row>(
          "SELECT * FROM app.automation_claim_deliveries($1)",
          [limit],
        );
        return rows.map((r) => ({
          deliveryId: String(r.delivery_id),
          claimToken: String(r.claim_token),
          attempt: Number(r.attempt),
          organizationId: String(r.organization_id),
          endpointId: String(r.endpoint_id),
          url: String(r.url),
          eventId: String(r.event_id),
          eventType: String(r.event_type),
          occurredAt: r.occurred_at as Date,
          data: r.data,
        }));
      }),

    deliverySecrets: (deliveryId, claimToken) =>
      single(async (connection) => {
        const { rows } = await connection.query<Row>(
          "SELECT * FROM app.automation_delivery_secrets($1, $2)",
          [deliveryId, claimToken],
        );
        return rows.map((r) => ({
          secretId: String(r.secret_id),
          version: Number(r.version),
          encryptedDataKey: r.encrypted_data_key as Buffer,
          iv: r.iv as Buffer,
          ciphertext: r.ciphertext as Buffer,
          authTag: r.auth_tag as Buffer,
        }));
      }),

    recordDeliveryResult: (input) =>
      single(async (connection) => {
        const { rows } = await connection.query<{
          delivery_status: string;
          next_attempt_at: Date | null;
        }>("SELECT * FROM app.automation_record_delivery_result($1, $2, $3, $4, $5)", [
          input.deliveryId,
          input.claimToken,
          input.httpStatus,
          input.errorCode,
          input.durationMs,
        ]);
        const row = rows[0];
        if (!row) throw new Error("Unexpected result of app.automation_record_delivery_result");
        return { status: row.delivery_status, nextAttemptAt: row.next_attempt_at };
      }),

    recordWorkflowError: (workflow, errorCode) =>
      single(async (connection) => {
        const { rows } = await connection.query<{ recorded: boolean }>(
          "SELECT app.automation_record_workflow_error($1, $2) AS recorded",
          [workflow, errorCode],
        );
        return rows[0]?.recorded === true;
      }),

    claimEmails: (limit) =>
      single(async (connection) => {
        const { rows } = await connection.query<Row>(
          "SELECT * FROM app.automation_claim_emails($1)",
          [limit],
        );
        return rows.map((r) => ({
          emailId: String(r.email_id),
          claimToken: String(r.claim_token),
          attempt: Number(r.attempt),
          organizationSlug: String(r.organization_slug),
          // NULL (no verified address) stays empty: the service refuses it (invalid_recipient).
          recipientEmail: typeof r.recipient_email === "string" ? r.recipient_email : "",
          notificationKind: String(r.notification_kind),
          template: String(r.template),
        }));
      }),

    recordEmailResult: (input) =>
      single(async (connection) => {
        const { rows } = await connection.query<{ email_status: string }>(
          "SELECT * FROM app.automation_record_email_result($1, $2, $3, $4, $5)",
          [
            input.emailId,
            input.claimToken,
            input.outcome,
            input.errorCode,
            input.providerMessageId,
          ],
        );
        const row = rows[0];
        if (!row) throw new Error("Unexpected result of app.automation_record_email_result");
        return { status: row.email_status };
      }),
  };
}
