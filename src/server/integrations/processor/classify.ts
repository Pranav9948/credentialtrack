/**
 * Stage 13.5 - error classification for the event processor (design 11.1, decision D2).
 *
 * Every error thrown while processing an event is put into exactly one class:
 *  - claim_lost: the event is no longer ours (other token, lease expired, already finished).
 *    The worker writes NOTHING: another worker or the expired-lease step owns the event now.
 *  - retryable:  may succeed later (database trouble, integration/organization temporarily
 *    inactive, acting member invalid, anything unknown). processor_fail_event retries with
 *    backoff and dead-letters after max_attempts (6), so a retryable error can never loop.
 *  - permanent:  will fail the same way every time (bad payload, scope removed, missing cohort
 *    or learner, business rule). The event becomes `failed` at once; replay is manual.
 *
 * Only the SQLSTATE and OUR OWN exception words (RAISE EXCEPTION '<code>') are used. PostgreSQL
 * message text, detail and hint are never read, stored or logged: a constraint detail can
 * contain key values (learner ids, e-mail addresses).
 */

export type FailureKind = "claim_lost" | "retryable" | "permanent";

export interface Classified {
  kind: FailureKind;
  /** Safe error code stored on the event (`^[a-z][a-z0-9_]{0,63}$`). */
  code: string;
  /** The SQLSTATE (5 characters) when the error came from PostgreSQL. */
  sqlstate?: string;
}

/** Our own exception words, by the SQLSTATE they are raised with (0048, 0049, 0054). */
const OWN_CODES: Record<string, Record<string, FailureKind>> = {
  "42501": {
    claim_invalid: "claim_lost",
    // Design 13.6 / 13.7: these can change back (re-enable, reactivate, reassign).
    integration_inactive: "retryable",
    organization_inactive: "retryable",
    integration_not_found: "retryable",
    acting_member_invalid: "retryable",
    // Configuration that the integration's admin removed: will not fix itself.
    scope_not_allowed: "permanent",
    event_type_not_allowed: "permanent",
  },
  "22023": {
    invalid_payload: "permanent",
    wrong_handler: "permanent",
    unknown_event_type: "permanent",
  },
  P0002: {
    cohort_not_found: "permanent",
    learner_not_found: "permanent",
  },
};

/** SQLSTATEs of our own business errors without a code word (the message is human text). */
const PERMANENT_STATES: Record<string, string> = {
  "23514": "business_rule", // enrollment guard trigger: cohort closed, program archived, ...
  "23503": "data_invalid", // foreign key
  "23502": "data_invalid", // not null
  "22P02": "data_invalid", // invalid text representation
  "22023": "invalid_input", // invalid parameter value without one of our words
};

/** Transient database states: retry with backoff. */
function transientCode(sqlstate: string): string | null {
  if (sqlstate === "40001") return "db_serialization";
  if (sqlstate === "40P01") return "db_deadlock";
  if (sqlstate === "55P03") return "lock_timeout";
  if (sqlstate === "57014") return "statement_timeout";
  if (sqlstate === "23505") return "db_conflict";
  if (/^57P0[1-3]$/.test(sqlstate)) return "db_unavailable"; // shutdown, crash, cannot connect
  if (sqlstate.startsWith("53")) return "db_unavailable"; // insufficient resources
  if (sqlstate.startsWith("08")) return "db_unavailable"; // connection exception
  return null;
}

const NODE_CONNECTION_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
]);

/** Errors the node pg driver throws without a SQLSTATE when the connection is lost. */
const CONNECTION_MESSAGES = [
  /^Connection terminated/,
  /^Client has encountered a connection error/,
  /^timeout expired$/,
  /^Query read timeout$/,
];

function field(error: unknown, name: string): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = (error as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

export function classifyProcessorError(error: unknown): Classified {
  const code = field(error, "code");
  // Node socket codes first: EPIPE looks like a 5-character SQLSTATE.
  if (code && NODE_CONNECTION_CODES.has(code)) return { kind: "retryable", code: "db_unavailable" };
  if (code && /^[0-9A-Z]{5}$/.test(code)) {
    const own = OWN_CODES[code];
    const word = field(error, "message");
    if (own && word && Object.hasOwn(own, word)) {
      return { kind: own[word], code: word, sqlstate: code };
    }
    if (Object.hasOwn(PERMANENT_STATES, code)) {
      return { kind: "permanent", code: PERMANENT_STATES[code], sqlstate: code };
    }
    const transient = transientCode(code);
    if (transient) return { kind: "retryable", code: transient, sqlstate: code };
    // Anything else (e.g. 42501 permission denied after a bad deployment, XX000
    // completion_mismatch): retry, bounded by max_attempts, then dead letter + replay.
    return { kind: "retryable", code: "internal", sqlstate: code };
  }
  const message = error instanceof Error ? error.message : "";
  if (CONNECTION_MESSAGES.some((pattern) => pattern.test(message))) {
    return { kind: "retryable", code: "db_unavailable" };
  }
  return { kind: "retryable", code: "internal" };
}
