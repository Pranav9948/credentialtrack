import "server-only";
import pino, { type DestinationStream, type Logger } from "pino";
import { AppError, databaseError } from "@/server/errors";
import { scrub, scrubString } from "./redact";

/**
 * Structured logging (Stage 6.1) with Pino.
 *
 * - JSON lines on stdout (CloudWatch-ready later). `LOG_FORMAT=pretty` (default in
 *   development) uses pino-pretty for readable local output.
 * - `LOG_LEVEL`: trace | debug | info | warn | error | fatal | silent.
 * - EVERY line is scrubbed (see redact.ts): secrets/tokens/cookies removed, emails masked.
 * - Errors are logged as { type, code, constraint, message?, stack? }. Database error text
 *   (which contains SQL and query parameters) is NEVER logged.
 */

type LogLine = Record<string, unknown>;
type Listener = (line: LogLine) => void;

// Shared across module reloads (tests reset modules), so captured logs see every instance.
const g = globalThis as unknown as { ctLogListeners?: Set<Listener>; ctLogger?: Logger };
const listeners = (g.ctLogListeners ??= new Set<Listener>());

const isTest = Boolean(process.env.VITEST);
const isDev = process.env.NODE_ENV === "development";
const format = process.env.LOG_FORMAT ?? (isDev ? "pretty" : "json");

/**
 * Drizzle puts the SQL and every parameter into the message of its own error. With a database code
 * databaseError() catches it; without one (for example a lost connection) only this does.
 */
const holdsQuery = (error: unknown, depth = 0): boolean =>
  error instanceof Error &&
  (("query" in error && "params" in error) || (depth < 3 && holdsQuery(error.cause, depth + 1)));

/** Logs an error safely: type and codes always; message only when it is safe. */
export function serializeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error, message: scrubString(String(error)) };

  const db = databaseError(error);
  if (db) {
    // Never the database message: it contains SQL and parameter values.
    return {
      type: error.name,
      dbCode: db.code,
      ...(db.constraint ? { constraint: db.constraint } : {}),
    };
  }
  if (error instanceof AppError) {
    return { type: error.name, code: error.code, message: error.message };
  }
  if (holdsQuery(error)) return { type: error.name, message: "Database query failed" };
  return {
    type: error.name,
    message: scrubString(error.message).slice(0, 500),
    stack: error.stack ? scrubString(error.stack).split("\n").slice(0, 8).join("\n") : undefined,
  };
}

function createDestination(): DestinationStream {
  if (isTest) {
    // Tests: capture only (no console noise) unless LOG_TO_STDOUT=1.
    return {
      write(line: string) {
        if (process.env.LOG_TO_STDOUT === "1") process.stdout.write(line);
      },
    };
  }
  if (format === "pretty") {
    // Development only (devDependency); Next.js does not bundle pino / pino-pretty.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pretty = require("pino-pretty") as (opts: object) => DestinationStream;
    return pretty({ colorize: true, translateTime: "SYS:HH:MM:ss.l", ignore: "pid,hostname" });
  }
  return pino.destination({ dest: 1, sync: false });
}

function notifyListeners(destination: DestinationStream): DestinationStream {
  return {
    write(line: string) {
      if (listeners.size > 0) {
        try {
          const parsed = JSON.parse(line) as LogLine;
          for (const listener of listeners) listener(parsed);
        } catch {
          // pretty output is not JSON; listeners are only used with JSON (tests).
        }
      }
      destination.write(line);
    },
  };
}

function createLogger(): Logger {
  const level = process.env.LOG_LEVEL ?? (isTest ? "debug" : isDev ? "debug" : "info");
  const json = isTest || format !== "pretty";

  return pino(
    {
      level,
      base: { service: "credentialtrack" },
      timestamp: pino.stdTimeFunctions.isoTime,
      messageKey: "msg",
      formatters: {
        level: (label) => ({ level: label }),
        // Runs on every line's fields (after serializers): remove secrets.
        log: (object) => scrub(object) as LogLine,
        bindings: (bindings) => scrub(bindings) as LogLine,
      },
      serializers: { err: serializeError, error: serializeError },
      hooks: {
        // Scrub message strings too (e.g. log.info("token " + x) by mistake).
        logMethod(args, method) {
          const safe = args.map((a) => (typeof a === "string" ? scrubString(a) : a));
          return method.apply(this, safe as Parameters<typeof method>);
        },
      },
    },
    json ? notifyListeners(createDestination()) : createDestination(),
  );
}

export const logger: Logger = (g.ctLogger ??= createLogger());

/**
 * Tests: capture every log line written while `fn` runs (as parsed JSON objects).
 *   const { lines, text } = await captureLogs(() => doSomething());
 */
export async function captureLogs<T>(
  fn: () => T | Promise<T>,
): Promise<{ result: T; lines: LogLine[]; text: string }> {
  const lines: LogLine[] = [];
  const listener: Listener = (line) => lines.push(line);
  listeners.add(listener);
  try {
    const result = await fn();
    return { result, lines, text: lines.map((l) => JSON.stringify(l)).join("\n") };
  } finally {
    listeners.delete(listener);
  }
}
