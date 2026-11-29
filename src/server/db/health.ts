import "server-only";
import { Client } from "pg";
import { getDatabaseUrl } from "@/server/env";
import { databaseErrorCode } from "@/server/errors";

/**
 * Database readiness (GET /api/health/ready, Step 6.4).
 *
 * The probe uses ITS OWN short-lived connection, never the app pool, so a slow or hanging
 * check can never hold a pool connection. The 2-second limit is real at every stage:
 * - connecting:   connectionTimeoutMillis aborts the TCP/TLS/auth handshake;
 * - the query:    statement_timeout makes PostgreSQL itself cancel it on the server;
 * - overall:      at the deadline the connection is force-closed (pg destroys the socket when
 *                 a query is still running), and it is always closed in `finally`.
 */
export const READINESS_TIMEOUT_MS = 2_000;

export type ProbeResult =
  | { ok: true; durationMs: number }
  | {
      ok: false;
      durationMs: number;
      reason: "timeout" | "error";
      /** SQLSTATE (e.g. "28P01") or system code (e.g. "ECONNREFUSED") - for logs only. */
      code?: string;
    };

export interface ProbeOptions {
  connectionString?: string;
  timeoutMs?: number;
  applicationName?: string;
  /** Tests only: a statement other than SELECT 1 (e.g. a slow one). */
  sql?: string;
}

class ProbeTimeout extends Error {}

/** Short error code for logs, never the message (which may contain host names or SQL). */
function codeOf(error: unknown): string | undefined {
  const dbCode = databaseErrorCode(error);
  if (dbCode) return dbCode;
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z_]{2,32}$/.test(code) ? code : undefined;
}

export async function probeDatabase(options: ProbeOptions = {}): Promise<ProbeResult> {
  const timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);

  const client = new Client({
    connectionString: options.connectionString ?? getDatabaseUrl(),
    connectionTimeoutMillis: timeoutMs,
    statement_timeout: timeoutMs,
    application_name: options.applicationName ?? "credentialtrack-ready",
  });
  // Connection drops are reported through the awaited calls below; never crash the process.
  client.on("error", () => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeout()), timeoutMs);
  });
  const work = (async () => {
    await client.connect();
    await client.query(options.sql ?? "SELECT 1");
  })();
  work.catch(() => {}); // its error is handled via the race below (or irrelevant after the deadline)

  let healthy = false;
  try {
    await Promise.race([work, deadline]);
    healthy = true;
    return { ok: true, durationMs: elapsed() };
  } catch (error) {
    if (error instanceof ProbeTimeout || databaseErrorCode(error) === "57014") {
      return { ok: false, durationMs: elapsed(), reason: "timeout" };
    }
    return { ok: false, durationMs: elapsed(), reason: "error", code: codeOf(error) };
  } finally {
    clearTimeout(timer);
    // Healthy connection: polite goodbye. Otherwise destroy the socket first: a graceful end
    // would wait for a server that may never answer (pg's end() only force-closes when a query
    // is active, not during the handshake). The server side is bounded by statement_timeout.
    if (!healthy) destroySocket(client);
    // Bounded, so `finally` can never hang (the socket is already gone in the failure case).
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      client.end().catch(() => {}),
      new Promise<void>((resolve) => {
        capTimer = setTimeout(resolve, 500);
      }),
    ]);
    clearTimeout(capTimer);
  }
}

/** pg has no public "destroy"; its socket is `client.connection.stream` (pg 8). */
function destroySocket(client: Client): void {
  const stream = (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection
    ?.stream;
  stream?.destroy();
}

/**
 * Shares one probe between requests that arrive while it is running, so a flood of readiness
 * requests opens at most one probe connection at a time.
 */
export function createReadinessCheck(probe: () => Promise<ProbeResult>) {
  let inFlight: Promise<ProbeResult> | undefined;
  return function check(): Promise<ProbeResult> {
    inFlight ??= probe().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}

export const checkDatabaseReadiness = createReadinessCheck(() => probeDatabase());
